// Live check of the compare-and-swap storage on the REAL database (Oracle ADB in production).
// Touches ONLY throwaway documents under one `_selftest_<random>` tenant id, and deletes every one of them at the end
// (also on failure). Reads users by a random address that cannot exist. Run inside the deployed pod:
//
//   kubectl -n <ns> exec deploy/aidlc -- npx tsx src/db/check-oracle-concurrency.ts
//
import assert from 'node:assert';
import { makeStore } from './factory';
import { docMutate } from './store';

(async () => {
    const store = await makeStore();
    const T = `_selftest_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, K = 'selftest';
    const made: string[] = [];
    const key = (k: string) => { made.push(k); return k; };
    let failed: unknown = null;
    try {
        console.log(`store: ${store.constructor.name} · scratch tenant ${T}`);
        // 1) docPut on a new key starts at version 0; a second docPut moves it on; readers never see _v.
        await store.docPut(T, K, key('a'), { n: 1 });
        assert.deepStrictEqual(await store.docGetV(T, K, 'a'), { data: { n: 1 }, v: 0 }, 'new row at version 0');
        await store.docPut(T, K, 'a', { n: 2 });
        assert.strictEqual((await store.docGetV(T, K, 'a'))!.v, 1, 'a plain write moves the version on');
        assert.deepStrictEqual(await store.docGet(T, K, 'a'), { n: 2 }, 'docGet hides _v');
        assert.ok((await store.docList(T, K, { limit: 10 })).every((r) => !('_v' in (r.data as object))), 'docList hides _v');
        // 2) docSwap: a stale version is refused, the current one wins exactly once.
        assert.strictEqual(await store.docSwap(T, K, 'a', 0, { n: 9, _v: 1 }), false, 'stale version refused');
        assert.strictEqual(await store.docSwap(T, K, 'a', 1, { n: 3, _v: 2 }), true, 'current version accepted');
        assert.strictEqual(await store.docSwap(T, K, 'a', 1, { n: 4, _v: 2 }), false, 'the same version cannot win twice');
        assert.deepStrictEqual(await store.docGetV(T, K, 'a'), { data: { n: 3 }, v: 2 });
        assert.strictEqual(await store.docSwap(T, K, key('missing'), 0, { n: 1 }), false, 'nothing to swap');
        // 3) docCreate: exactly one of two creates wins (payments rely on this).
        const c = await Promise.all([store.docCreate(T, K, key('claim'), { by: 1 }), store.docCreate(T, K, 'claim', { by: 2 })]);
        assert.deepStrictEqual(c.slice().sort(), [false, true], 'one create wins');
        // 4) docMutate under real concurrency: 25 increments from parallel writers, none lost.
        await Promise.all(Array.from({ length: 25 }, () => docMutate<{ n: number }>(store, T, K, key('ctr'), (cur) => ({ n: (cur?.n || 0) + 1 }), 60)));
        assert.deepStrictEqual(await store.docGet(T, K, 'ctr'), { n: 25 }, '25 concurrent increments');
        // 5) A plain write between a read and a swap makes the swap fail (so docMutate retries instead of overwriting).
        const seen = (await store.docGetV(T, K, 'ctr'))!.v;
        await store.docPut(T, K, 'ctr', { n: 100 });
        assert.strictEqual(await store.docSwap(T, K, 'ctr', seen, { n: 26, _v: seen + 1 }), false, 'swap after a plain write refused');
        // 6) The multi-workspace lookup's SQL runs (a random address has no rows).
        assert.deepStrictEqual(await store.listUsersByEmail(`nobody-${T}@selftest.invalid`), [], 'listUsersByEmail');
        console.log('\n✅ compare-and-swap storage on this database: versions, swap, create race, 25-way concurrency, plain-write backstop, user lookup — ALL PASS');
    } catch (e) { failed = e; }
    for (const k of new Set(made)) await store.docDelete(T, K, k).catch(() => undefined);
    const left = await store.docList(T, K, { limit: 10 }).catch(() => []);
    console.log(left.length ? `⚠ ${left.length} scratch document(s) could not be removed under ${T}` : `cleaned up: no scratch documents left under ${T}`);
    if (failed) { console.error('\n✗ check FAILED:', (failed as Error)?.message || failed); process.exit(1); }
    process.exit(0);
})().catch((e) => { console.error('\n✗ check could not run:', e?.message || e); process.exit(1); });
