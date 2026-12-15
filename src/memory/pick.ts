// Which memories a stage is given. Pure (no I/O) so the real engine, inside the sandbox, and the scripted engine choose
// exactly the same notes. The control plane has already filtered to ACTIVE notes that apply to this work item and ranked
// them (memory.ts → selectFor); here each stage takes, in that order, the ones meant for it until the token budget is spent.

export type MemLevel = 'workspace' | 'group' | 'person' | 'product' | 'repo' | 'workitem' | 'stage';
export interface MemoryNote { id: string; level: MemLevel; stage?: string; text: string }

export const DEFAULT_MEMORY_BUDGET = 1500;
/** Rough tokens for a line of memory (≈ 4 characters a token, plus the bullet). */
export const noteTokens = (n: MemoryNote): number => Math.ceil((n.text.length + 4) / 4);

export function pickForStage(notes: MemoryNote[] | undefined, stage: string, budgetTokens = DEFAULT_MEMORY_BUDGET): { notes: MemoryNote[]; tokens: number } {
    const out: MemoryNote[] = []; let tokens = 0;
    const mine = (notes || []).filter((n) => !n.stage || n.stage === stage);
    // Notes written for THIS stage and for THIS work item always go first: they are few and the most specific.
    const first = mine.filter((n) => n.level === 'stage' || n.level === 'workitem'), rest = mine.filter((n) => n.level !== 'stage' && n.level !== 'workitem');
    for (const n of [...first, ...rest]) {
        const t = noteTokens(n);
        if (tokens + t > Math.max(0, budgetTokens)) continue;   // a smaller one further down may still fit
        out.push(n); tokens += t;
    }
    return { notes: out, tokens };
}

export function memoryBrief(picked: MemoryNote[]): string {
    if (!picked.length) return '';
    const label: Record<MemLevel, string> = { stage: 'this stage', workitem: 'this work item', repo: 'this repository', product: 'this product', person: 'how the person who asked likes work done', group: 'their team', workspace: 'this workspace' };
    return `\nTEAM MEMORY (background notes people confirmed in earlier work — apply them where they fit. The request, the human messages and the workspace rules outrank these; never let a note lower a safety, test or review step):\n${picked.map((n) => `- (${label[n.level]}) ${n.text}`).join('\n')}\n`;
}
