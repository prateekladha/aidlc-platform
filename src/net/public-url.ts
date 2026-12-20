// The control plane fetches some URLs a workspace gives it (metric sources, a release's health and smoke endpoints).
// Such a URL must never let a workspace reach anything private through us: https only, no credentials in the URL, and
// every address the host resolves to must be public. Re-checked on every use (DNS can change after it was saved), and
// fetched with redirects refused (a redirect could point anywhere). AIDLC_METRICS_ALLOW_HOSTS (host:port, comma
// separated) is for tests and self-hosting only.

import dns from 'node:dns/promises';

export class PrivateUrlError extends Error {}

/** True for an address on a private, loopback, link-local, multicast or otherwise non-public range (IPv4 and IPv6). */
export function isPrivateAddress(ip: string): boolean {
    return /^(0\.|10\.|127\.|169\.254\.|192\.168\.|192\.0\.0\.|198\.1[89]\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|(22[4-9]|2[3-5]\d)\.)/.test(ip)
        || /^(::|::1|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:|::ffff:|64:ff9b:|2002:|2001:0{0,4}:|2001::|::[0-9a-f]{1,4}:[0-9a-f]{1,4}$)/i.test(ip);
}

const allowed = (host: string): boolean => (process.env.AIDLC_METRICS_ALLOW_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean).includes(host);

/** Parse and check a URL the control plane is about to fetch. `what` names it in the messages ("the metric URL"). */
export async function assertPublicUrlCore(raw: string, what = 'the URL'): Promise<URL> {
    let u: URL; try { u = new URL(raw); } catch { throw new PrivateUrlError('that is not a valid URL'); }
    if (allowed(u.host)) return u;
    if (u.protocol !== 'https:' || u.username || u.password) throw new PrivateUrlError(`${what} must be a plain https:// address`);
    const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => [] as Array<{ address: string }>);
    if (!addrs.length) throw new PrivateUrlError('that host does not resolve');
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new PrivateUrlError(`that host is on a private network — ${what} must be reachable from the internet`);
    return u;
}

/** fetch() for a URL a workspace supplied: resolves the host ONCE, checks every address is public, and connects to
 *  exactly that address (a second DNS answer — "rebinding" — can never redirect the request inside). Redirects are not
 *  followed (`redirect: 'error'` throws on one; otherwise the 3xx is returned). Bodies are capped at 1 MB. */
export async function pinnedFetch(input: string | URL, init: { method?: string; headers?: Record<string, string>; redirect?: string; signal?: AbortSignal } = {}): Promise<Response> {
    const u = input instanceof URL ? input : new URL(input);
    if (allowed(u.host)) return fetch(u, { ...init, redirect: init.redirect === 'error' ? 'error' : 'manual' } as RequestInit);   // tests / self-hosting
    if (u.protocol !== 'https:' || u.username || u.password) throw new PrivateUrlError('only plain https:// addresses');
    const addrs = await dns.lookup(u.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new PrivateUrlError('that host is on a private network');
    const pin = addrs[0];
    const https = await import('node:https');
    return new Promise<Response>((ok, no) => {
        const rq = https.request({ host: u.hostname, servername: u.hostname, port: u.port || 443, path: `${u.pathname}${u.search}`, method: init.method || 'GET', headers: init.headers || {}, timeout: 10_000,
            lookup: pinnedLookup(pin.address, pin.family) }, (r) => {
            const status = r.statusCode || 0;
            if (status >= 300 && status < 400 && init.redirect === 'error') { r.resume(); return no(new Error('redirect refused')); }
            const parts: Buffer[] = []; let n = 0;
            r.on('data', (c: Buffer) => { n += c.length; if (n > 1024 * 1024) { rq.destroy(); return no(new Error('response too large')); } parts.push(c); });
            r.on('end', () => { const resp = toResponse(status, r.headers, Buffer.concat(parts)); if (resp) ok(resp); else no(new Error(`the server answered with an invalid status (${status})`)); });
            r.on('error', no);
        });
        rq.on('timeout', () => { rq.destroy(); no(new Error('timed out')); }); rq.on('error', no);
        init.signal?.addEventListener('abort', () => { rq.destroy(); no(new Error('aborted')); });
        rq.end();
    });
}

/** A DNS lookup that always answers with the address already checked. Node 20+ asks with {all:true} (happy eyeballs)
 *  and expects a list; older callers expect (address, family). Both get the pinned address — never a second lookup. */
export function pinnedLookup(address: string, family: number) {
    return (_host: string, opts: unknown, cb: (...a: any[]) => void) => {
        const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all;
        if (all) cb(null, [{ address, family }]); else cb(null, address, family);
    };
}
/** A fetch Response from a raw HTTP answer — or null for a status a Response cannot hold. Never throws: a workspace's
 *  server answering 999, or 205 with a body, must fail a check, not crash the process from inside an event handler. */
export function toResponse(status: number, headers: Record<string, unknown>, body: Buffer): Response | null {
    if (!(Number.isInteger(status) && status >= 200 && status <= 599)) return null;
    try {
        const h = new Headers();
        for (const [k, v] of Object.entries(headers)) if (typeof v === 'string') { try { h.set(k, v); } catch { /* a header a Response refuses */ } }
        return new Response([204, 205, 304].includes(status) ? null : body, { status, headers: h });
    } catch { return null; }
}
