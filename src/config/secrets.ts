// Optional-integration settings (GitHub App, Google sign-in). A value comes from the environment, or — on
// Kubernetes — from a file in AIDLC_SECRETS_DIR, where the cluster mounts the integration's Secret. Files
// are re-read (briefly cached), so an integration switches on within a minute or two of its Secret
// appearing: no restart, and no dependency on the order things were created in.

import fs from 'node:fs';
import path from 'node:path';

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; value: string }>();

export function setting(name: string): string {
    const fromEnv = (process.env[name] || '').trim();
    if (fromEnv) return fromEnv;
    const dir = (process.env.AIDLC_SECRETS_DIR || '').trim();
    if (!dir || !/^[A-Z0-9_]+$/.test(name)) return '';
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    let value = '';
    try { value = fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { /* not mounted (yet) */ }
    cache.set(name, { at: Date.now(), value });
    return value;
}

/** Test hook. */
export function clearSettingsCache(): void { cache.clear(); }
