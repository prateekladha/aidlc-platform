// Entry point for the control plane. Builds the app (see app.ts), clears runs a previous process left
// behind, and listens.
//
// Run:  npx tsx --env-file=.env src/http/server.ts   (PORT=8787 by default)

import { makeStore } from '../db/factory';
import { createApp } from './app';

const PORT = Number(process.env.PORT) || 8787;
(async () => {
    const store = await makeStore();
    const app = createApp({ store });
    const reaped = await app.reapInterruptedRuns().catch((e) => { console.error('[boot] could not reap interrupted runs:', e?.message || e); return 0; });
    if (reaped) console.log(`[boot] marked ${reaped} interrupted run(s) as failed`);
    // Scheduled work: check once a minute for anything due.
    setInterval(() => { app.tickSchedules(Date.now(), { awaitPoll: false }).catch((e) => console.error('[schedule] tick failed:', e?.message || e)); }, 60_000).unref();
    app.server.listen(PORT, () => console.log(`aidlc-platform on http://localhost:${PORT}  (sandbox: ${app.sandboxKind}, engine: ${app.engineKind})`));
    const stop = () => { app.server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
})().catch((e) => { console.error('[boot] failed to start:', e?.message || e); process.exit(1); });
