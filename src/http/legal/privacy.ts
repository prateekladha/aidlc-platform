// The privacy policy, rendered in the blog template at /privacy. It describes what the code actually does — when a data
// flow changes (a new provider, a new signal), change this page in the same change.
export const PRIVACY_UPDATED = '2026-12-18';
export const PRIVACY_HTML = `
<p class="lead">What Sliploop collects, why, who else processes it, and the choices you have. Written to match how the product actually works.</p>

<h2>Who we are</h2>
<p>Sliploop (sliploop.dev) is an autonomous, human-gated software delivery service. Questions about privacy, or a request about your data: use the <a href="/contact?topic=privacy">contact form</a>.</p>

<h2>What we collect</h2>
<ul>
<li><b>Your account:</b> name, email address, a password hash (never the password), and — when you sign in with Google or GitHub — the name, email, profile photo and GitHub account id and login those providers share.</li>
<li><b>Your workspace:</b> what you and your team put into it and what the agents produce: work items, PRDs, designs, conversations, approvals, rules, memories, knowledge files, settings, connected repositories and the pull requests made from them.</li>
<li><b>Your code:</b> each step runs in an isolated sandbox that checks out the repository with a short-lived token; the repository index stores file paths, summaries and symbols. Secrets you save are encrypted at rest and decrypted only for the step that needs them.</li>
<li><b>Usage and billing:</b> tokens used per step, credits, plan and payment status.</li>
<li><b>Security records:</b> an audit log of actions in your workspace (kept 90 days), and the IP address of requests, used for rate limiting.</li>
<li><b>Contact requests:</b> the name, email, company and message you send through the contact form.</li>
</ul>

<h2>Who processes it for us</h2>
<ul>
<li><b>Hosting:</b> Oracle Cloud (Mumbai region) runs Sliploop and stores its database.</li>
<li><b>AI models:</b> to do the work, the agents send your work item, the relevant code and context to the model provider your workspace uses — by default DeepSeek, through Sliploop's own key; or the provider of a key you add yourself, under your agreement with them.</li>
<li><b>Embeddings (search by meaning):</b> unless your workspace turns it off or uses its own provider, Sliploop's embeddings provider (Mistral) receives: for the repository index, each file's path, summary and symbol names (not the file's contents); the text of memories and knowledge files; and each step's request text (title, request and your messages), so the most relevant code, memories and knowledge can be found.</li>
<li><b>GitHub:</b> to read your repositories, open pull requests, and keep reviews, comments and merges in sync.</li>
<li><b>Email:</b> invitation emails are sent through an email delivery provider (Resend or Brevo).</li>
<li><b>Payments:</b> Razorpay processes payments; we never see or store card details.</li>
<li><b>Notifications to us:</b> when someone signs up, joins a workspace or sends a contact request, the operator receives the name, email and workspace name (and the message, for a contact request) in a private Telegram chat; contact requests may also be posted to the operator's own Slack or Teams channel.</li>
</ul>

<h2>Analytics and advertising</h2>
<p>On our <b>public pages</b> (home, docs, blog, contact, status, this privacy page) — never inside the signed-in app, never on the sign-in page, and not on the home page while you are signed in — we may use:</p>
<ul>
<li><b>PostHog</b>, for product analytics: pages viewed and how visitors move through the site. It is served through our own domain, which passes your IP address on to PostHog (used for approximate location); web addresses are recorded without their query strings (except campaign tags such as <code>utm_*</code>), and pages whose address carries a token load no analytics at all.</li>
<li><b>The OpenAI Ads pixel</b>, to measure whether ads in ChatGPT led to a visit, a sign-up or a contact request. It sets first-party cookies (<code>__oppref</code>, the ad click; <code>__obref</code>, a random browser reference).</li>
</ul>
<p><b>When you sign up</b> (or send a contact request), Sliploop reports the conversion to OpenAI Ads from its server so the ad that brought you can be credited. That report contains a <b>SHA-256 hash of your email address</b> (and of your account id), your <b>IP address</b> and your <b>browser's user agent</b>, plus the ad-click and browser references above if they exist. Your email address itself is never sent. The sign-up is also recorded in PostHog under the anonymous id from your earlier visits to our public pages.</p>
<p>To opt out: block cookies for sliploop.dev on our public pages, or use a content blocker — Sliploop works the same without them.</p>

<h2>Cookies</h2>
<ul>
<li><b>Needed to run Sliploop:</b> <code>aidlc_session</code> (keeps you signed in), and short-lived cookies used during sign-in and while connecting GitHub (<code>aidlc_oauth</code>, <code>aidlc_next</code>, <code>aidlc_gh_install</code>).</li>
<li><b>Analytics (public pages only):</b> PostHog's <code>ph_…</code> cookie.</li>
<li><b>Advertising measurement (public pages only):</b> <code>__oppref</code> and <code>__obref</code>, set by the OpenAI Ads pixel.</li>
</ul>
<p>Our pages also load fonts from Google Fonts, which receives your IP address when it serves them.</p>

<h2>What we don't do</h2>
<ul>
<li>We don't sell your personal data.</li>
<li>We don't use your code or workspace content for advertising, and we don't run analytics inside the signed-in app.</li>
<li>Pull-request comments from people outside your workspace are shown to you but never given to the agents as instructions.</li>
</ul>

<h2>How long we keep it</h2>
<p>Workspace content stays while your workspace exists. Memories and knowledge files you remove go to a bin for 30 days, where you can restore them, before they are deleted. The audit log keeps 90 days. Ask us through the <a href="/contact?topic=privacy">contact form</a> to delete your account and workspace data; billing records may be kept as long as the law requires.</p>

<h2>Your choices and rights</h2>
<p>You can see and change your profile in Settings, unlink your GitHub account, leave a workspace, and remove repositories, memories and knowledge files. You can ask for a copy of your data, a correction, or deletion through the <a href="/contact?topic=privacy">contact form</a>; depending on where you live (for example under India's Digital Personal Data Protection Act or the EU GDPR) you may have further rights, including to complain to a data-protection authority.</p>

<h2>Changes</h2>
<p>When this policy changes, the updated version is posted here and the date at the top changes with it.</p>
`;
