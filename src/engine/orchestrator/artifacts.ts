// Run-artifact store (screenshots, test video, reports the agent produces). The engine does not know where
// artifacts live: the process hosting a run installs a sink (the isolated runner posts them to the control
// plane over its run-scoped callback). With no sink installed, artifacts are simply not kept and callers
// degrade gracefully.
export type ArtifactSink = (a: { workItemId: string; name: string; contentType: string; data: Buffer }) => Promise<{ ref: string; url: string } | null>;
let sink: ArtifactSink | null = null;
/** Per-artifact ceiling. Bigger files (a long video) are skipped, never truncated. */
export const MAX_ARTIFACT_BYTES = 12 * 1024 * 1024;

export function setArtifactSink(fn: ArtifactSink | null): void { sink = fn; }

export async function putArtifact(workItemId: string, name: string, buf: Buffer, contentType: string): Promise<{ ref: string; url: string } | null> {
    if (!sink || !buf?.length || buf.length > MAX_ARTIFACT_BYTES) return null;
    try { return await sink({ workItemId, name, contentType, data: buf }); } catch { return null; }
}

export const artifactsEnabled = (): boolean => !!sink;
