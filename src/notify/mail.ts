// Transactional email (invitations). Plain HTTPS to the provider's API — no SDK, no SMTP library.
// Providers: Resend (default; free tier 3,000/month, 100/day) or Brevo (free tier 300/day, adds its footer).
// Configuration (all optional — without a key, nothing is sent and the caller falls back to a link to copy):
//   AIDLC_MAIL_API_KEY   the provider API key (OCI Vault)
//   AIDLC_MAIL_PROVIDER  resend | brevo           (default resend)
//   AIDLC_MAIL_FROM      "Sliploop <invites@sliploop.dev>" — an address on a domain verified with the provider
//   AIDLC_MAIL_API_URL   override the provider's base URL (tests)

import { setting } from '../config/secrets';

export interface Mail { to: string; subject: string; text: string; html: string; replyTo?: string }
export type MailResult = { sent: true; id?: string } | { sent: false; reason: string };

export function mailConfigured(): boolean { return !!setting('AIDLC_MAIL_API_KEY') && !!process.env.AIDLC_MAIL_FROM; }

const EMAIL_RE = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;
/** "Name <addr@x>" or "addr@x" → parts (the provider APIs want them separately or as one string). */
function parseFrom(v: string): { name?: string; email: string } | null {
    const m = /^\s*(?:"?([^"<]{1,80}?)"?\s*)?<([^<>\s]+)>\s*$/.exec(v);
    const email = (m ? m[2] : v).trim();
    return EMAIL_RE.test(email) ? { name: m?.[1]?.trim() || undefined, email } : null;
}

export async function sendMail(mail: Mail): Promise<MailResult> {
    const key = setting('AIDLC_MAIL_API_KEY'), fromRaw = process.env.AIDLC_MAIL_FROM || '';
    if (!key || !fromRaw) return { sent: false, reason: 'email is not configured on this deployment' };
    const from = parseFrom(fromRaw);
    if (!from) return { sent: false, reason: 'AIDLC_MAIL_FROM is not a valid address' };
    if (!EMAIL_RE.test(mail.to)) return { sent: false, reason: 'not a valid recipient' };
    const provider = (process.env.AIDLC_MAIL_PROVIDER || 'resend').toLowerCase();
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10_000);
    try {
        let res: Response;
        if (provider === 'brevo') {
            res = await fetch(`${(process.env.AIDLC_MAIL_API_URL || 'https://api.brevo.com').replace(/\/+$/, '')}/v3/smtp/email`, {
                method: 'POST', signal: ctl.signal, headers: { 'api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ sender: { email: from.email, ...(from.name ? { name: from.name } : {}) }, to: [{ email: mail.to }], subject: mail.subject, htmlContent: mail.html, textContent: mail.text, ...(mail.replyTo ? { replyTo: { email: mail.replyTo } } : {}) }),
            });
        } else {
            res = await fetch(`${(process.env.AIDLC_MAIL_API_URL || 'https://api.resend.com').replace(/\/+$/, '')}/emails`, {
                method: 'POST', signal: ctl.signal, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ from: from.name ? `${from.name} <${from.email}>` : from.email, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text, ...(mail.replyTo ? { reply_to: mail.replyTo } : {}) }),
            });
        }
        const j: any = await res.json().catch(() => ({}));
        if (!res.ok) return { sent: false, reason: `the email provider refused it (${res.status}${j?.message ? `: ${String(j.message).slice(0, 160)}` : ''})` };
        return { sent: true, id: j?.id || j?.messageId };
    } catch (e: any) {
        return { sent: false, reason: e?.name === 'AbortError' ? 'the email provider did not answer in time' : 'could not reach the email provider' };
    } finally { clearTimeout(timer); }
}

const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** One line of text: no line breaks (they could forge headers in some clients) and no control characters. */
const line = (s: string, max = 120) => String(s || '').replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

export function invitationMail(o: { to: string; workspace: string; invitedBy: string; role: string; link: string; expiresAt: string; hasAccount: boolean }): Mail {
    const ws = line(o.workspace, 80), by = line(o.invitedBy, 120), role = o.role === 'admin' ? 'an admin' : o.role === 'manager' ? 'an approvals manager' : 'a member';
    const until = new Date(o.expiresAt).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, '');
    const how = o.hasAccount ? 'Sign in with your existing Sliploop account to accept — you keep your other workspaces.' : 'Choose a password (or continue with Google or GitHub) to accept.';
    const subject = line(`${by} invited you to ${ws} on Sliploop`, 150);
    const text = [`${by} invited you to join "${ws}" on Sliploop as ${role}.`, '', how, '', `Accept: ${o.link}`, '', `This invitation expires on ${until}. If you were not expecting it, ignore this email.`].join('\n');
    const html = `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1b1f27">
<div style="max-width:520px;margin:0 auto;padding:32px 20px"><div style="background:#fff;border:1px solid #e3e6ec;border-radius:12px;padding:28px">
<div style="font-weight:700;font-size:15px;margin-bottom:18px">Sliploop</div>
<p style="font-size:16px;line-height:1.5;margin:0 0 12px"><b>${esc(by)}</b> invited you to join <b>${esc(ws)}</b> as ${esc(role)}.</p>
<p style="font-size:14px;line-height:1.5;color:#4b5261;margin:0 0 22px">${esc(how)}</p>
<a href="${esc(o.link)}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:8px">Accept the invitation</a>
<p style="font-size:12.5px;line-height:1.5;color:#7a8191;margin:22px 0 0">Expires ${esc(until)}. If the button does not work, open this link:<br><span style="word-break:break-all">${esc(o.link)}</span></p>
</div><p style="font-size:12px;color:#7a8191;text-align:center;margin-top:14px">You received this because someone entered your address in a Sliploop workspace. If you were not expecting it, ignore it.</p></div></body></html>`;
    return { to: o.to, subject, text, html };
}
