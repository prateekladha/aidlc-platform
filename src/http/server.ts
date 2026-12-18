// Entry point for the control plane. Builds the app (see app.ts), clears runs a previous process left
// behind, and listens.
//
// Run:  npx tsx --env-file=.env src/http/server.ts   (PORT=8787 by default)

import { pollEmbedBatches } from '../context/embed';
import { makeStore } from '../db/factory';
import { createApp } from './app';

const PORT = Number(process.env.PORT) || 8787;
(async () => {
    const store = await makeStore();
    const app = createApp({ store });
    // Say we are alive before looking for interrupted runs: another process (the one a deploy is replacing) may still
    // be finishing runs, and is only treated as gone once it stops saying so.
    await app.heartbeat().catch(() => undefined);
    const beat = setInterval(() => { app.heartbeat().catch(() => undefined); }, 30_000); beat.unref();
    const reap = async (when: string) => { const n = await app.reapInterruptedRuns().catch((e) => { console.error(`[${when}] could not reap interrupted runs:`, e?.message || e); return 0; }); if (n) console.log(`[${when}] marked ${n} interrupted run(s) as failed`); };
    await reap('boot');
    // Scheduled work: check once a minute for anything due; and every 2 minutes, clear runs whose process died.
    const ticks = setInterval(() => { app.tickSchedules(Date.now(), { awaitPoll: false }).catch((e) => console.error('[schedule] tick failed:', e?.message || e)); }, 60_000); ticks.unref();
    const reaps = setInterval(() => { void reap('sweep'); }, 120_000); reaps.unref();
    // A Stop clicked on another instance for a run this one is looking after: picked up within seconds.
    const stops = setInterval(() => { app.pollStops().catch(() => undefined); }, 3000); stops.unref();
    // Search engines hear about new/changed public pages a minute after a deploy (only what changed; once across servers).
    const idxT = setTimeout(() => { app.pingIndexNow().catch((e) => console.error('[indexnow]', e?.message || e)); }, 60_000); idxT.unref();
    const liveT = setInterval(() => { app.pollLive().catch(() => undefined); }, 1000); liveT.unref();
    // Batch embeddings (half price): apply the ones that finished. Any server may do it — results are written by version.
    const embedT = setInterval(() => { pollEmbedBatches(store).then((r) => { if (r.applied || r.failed) console.log(`[embed] batches: ${r.applied} applied, ${r.failed} fell back, ${r.pending} pending`); }).catch(() => undefined); }, 5 * 60_000); embedT.unref();   // notices other servers published → this server's browsers
    const pays = setInterval(() => { app.reconcilePayments().then((n) => { if (n) console.log(`[razorpay] reconciliation applied ${n} payment(s)`); }).catch(() => undefined); }, 30_000); pays.unref();   // cheap: only orders whose next back-off check is due are asked about
    app.server.listen(PORT, () => console.log(`aidlc-platform on http://localhost:${PORT}  (sandbox: ${app.sandboxKind}, engine: ${app.engineKind})`));
    // A deploy (or scale-down) asks this process to stop. Runs it started are still working in their own pods and call
    // back HERE first (this pod's own address). So: start nothing new, keep answering for a while, and leave once they
    // have all reported or the drain limit is reached. Whatever is still running then is finished by another instance.
    let stopping = false;
    const stop = (sig: string) => {
        if (stopping) return; stopping = true;
        clearInterval(ticks); clearInterval(reaps);   // (stops keep being picked up while draining)
        // Runs that outlast the drain are not lost: their runners switch to another instance, which finishes them.
        const limit = Date.now() + (Number(process.env.AIDLC_DRAIN_MS) || 10 * 60_000);
        const left0 = app.drain();
        console.log(`[stop] ${sig}: draining — ${left0} run(s) still in progress`);
        const check = setInterval(() => {
            const left = app.inflightCount();   // every run this process is looking after, until it is fully finished
            if (left > 0 && Date.now() < limit) return;
            clearInterval(check); clearInterval(beat);
            console.log(left ? `[stop] drain limit reached with ${left} run(s) still in progress` : '[stop] all runs reported — exiting');
            app.server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref();
        }, 2000);
    };
    process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'));
})().catch((e) => { console.error('[boot] failed to start:', e?.message || e); process.exit(1); });
