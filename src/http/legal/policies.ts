// Terms, refunds and delivery — the pages a payment provider's website review looks for. Only a support email and phone
// are published (AIDLC_SUPPORT_EMAIL, AIDLC_SUPPORT_PHONE), next to the contact form; no name or address.
// Prices are restated here in plain words; they must match src/billing/razorpay.ts and the Team price setting.

export interface Business { name: string; address: string; email: string; phone: string; jurisdiction: string }
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export const POLICIES_UPDATED = '2026-12-19';

export function businessBlock(b: Business): string {
    const rows = [b.email && `Email: <a href="mailto:${esc(b.email)}">${esc(b.email)}</a>`, b.phone && `Phone: <a href="tel:${esc(b.phone.replace(/[^0-9+]/g, ''))}">${esc(b.phone)}</a>`].filter(Boolean);
    return `<p>Questions about a payment or your account: contact us through the <a href="/contact">contact form</a>${rows.length ? `, or:<br>${rows.join('<br>')}` : '.'}</p>`;
}

export function termsHtml(b: Business, teamInr: number): string {
    const who = b.name ? esc(b.name) : 'the operator of Sliploop';
    return `
<p class="lead">These terms govern your use of Sliploop (sliploop.dev), provided by ${who} ("we"). By creating an account or using the service you agree to them.</p>
<h2>The service</h2>
<p>Sliploop runs a software-delivery pipeline of AI agents on repositories you connect, and stops for a person at each approval gate. You decide what is merged and deployed. Output produced by AI models can be wrong; you are responsible for reviewing it before you approve it.</p>
<h2>Your account and workspace</h2>
<ul><li>You must give accurate information and keep your sign-in secure. You are responsible for activity in your workspace, including by people you invite and API keys you create.</li>
<li>You keep all rights to your code, content and the work produced for you. You give us the permission needed to run the service on it, as described in the <a href="/privacy">privacy policy</a>.</li></ul>
<h2>Acceptable use</h2>
<p>Do not use Sliploop to break the law, infringe others' rights, attack or probe systems you do not own, send spam, or try to get around its limits, gates or security. We may suspend a workspace that does, and will tell you why where we can.</p>
<h2>Plans, credits and payment</h2>
<ul><li><b>Free</b> — ₹0, with a daily limit on new work items and starter credits.</li>
<li><b>Team</b> — ₹${teamInr.toLocaleString('en-IN')} per workspace for 30 days, or ₹${(teamInr * 10).toLocaleString('en-IN')} for 12 months. Each period is paid once in advance and <b>does not renew automatically</b>; nothing is charged again unless you buy another period.</li>
<li><b>Credits</b> — prepaid, for runs on Sliploop's model, at ₹349 per million tokens (cached input at a tenth, off-peak hours at half). A run does not start on an empty wallet.</li>
<li>Prices are in Indian rupees, and the price shown at checkout is the amount charged. Payments are processed by Razorpay; we never see or store card details. Payments are non-refundable — see the <a href="/refunds">cancellation and refund policy</a>.</li></ul>
<h2>Third-party services</h2>
<p>The service relies on GitHub, model providers and other processors listed in the privacy policy. Their availability is outside our control.</p>
<h2>Availability and changes</h2>
<p>We work to keep Sliploop available but do not guarantee uninterrupted service. We may change features; a change to prices never affects a period you have already paid for.</p>
<h2>Open-source licence</h2>
<p>The platform's source code is licensed under the GNU AGPL-3.0. These terms cover the hosted service at sliploop.dev.</p>
<h2>Liability</h2>
<p>To the extent the law allows, the service is provided "as is", and our total liability for any claim is limited to the amount you paid us in the three months before it arose. We are not liable for indirect or consequential losses, or for changes you approved and merged.</p>
<h2>Ending your use</h2>
<p>You can stop using Sliploop at any time and ask us to delete your workspace. We may close an account that breaks these terms.</p>
<h2>Governing law</h2>
<p>These terms are governed by the laws of India${b.jurisdiction ? `, and the courts of ${esc(b.jurisdiction)} have jurisdiction` : ''}.</p>
<h2>Contact</h2>
${businessBlock(b)}`;
}

export function refundsHtml(b: Business, teamInr: number): string {
    return `
<p class="lead">All payments for Sliploop are final and non-refundable. There are no subscriptions that renew by themselves, so there is never anything to cancel to stop a charge.</p>
<h2>Team plan</h2>
<p>A Team period (₹${teamInr.toLocaleString('en-IN')} for 30 days, or ₹${(teamInr * 10).toLocaleString('en-IN')} for 12 months) is paid once, in advance, and ends on its own. It is not refunded, in whole or in part.</p>
<h2>Credits</h2>
<p>Credits are prepaid and are not refunded, whether used or not. Free starter credits have no cash value.</p>
<h2>If something went wrong</h2>
<p>If a payment did not reach your workspace, was taken twice, or anything else about it looks wrong, contact us through the <a href="/contact?topic=billing">contact form</a> with your workspace name and the payment or order id, and we will look into it.</p>
${businessBlock(b)}`;
}

export function deliveryHtml(b: Business): string {
    return `
<p class="lead">Sliploop is an online software service. Nothing is shipped physically.</p>
<h2>How you receive what you buy</h2>
<ul><li><b>Team plan:</b> active in your workspace as soon as the payment is confirmed — usually within a minute — for the period you bought.</li>
<li><b>Credits:</b> added to your workspace's wallet as soon as the payment is confirmed.</li>
<li>Both are visible in Settings → Billing. If a confirmed payment has not appeared within 30 minutes, contact us with the order id.</li></ul>
<h2>Where the service is available</h2>
<p>Sliploop is used in a web browser at sliploop.dev from anywhere it is lawful to do so.</p>
${businessBlock(b)}`;
}
