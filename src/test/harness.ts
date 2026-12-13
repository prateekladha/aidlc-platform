// Tiny zero-dependency test harness shared by the test files. Each file registers cases with it();
// run.ts executes them in order.
export const cases: Array<[string, () => Promise<void>]> = [];
export const it = (name: string, fn: () => Promise<void>): void => { cases.push([name, fn]); };

export async function runAll(label: string): Promise<void> {
    let failed = 0;
    for (const [name, fn] of cases) {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e: any) { failed += 1; console.log(`  ✗ ${name}\n      ${e?.stack || e?.message || e}`); }
    }
    console.log('');
    if (failed) { console.log(`${label}: ${failed}/${cases.length} FAILED`); process.exit(1); }
    console.log(`${label}: all ${cases.length} passed`);
    process.exit(0);
}
