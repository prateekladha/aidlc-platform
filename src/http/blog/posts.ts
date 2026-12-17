// Blog posts for sliploop.dev/blog. Plain data: each post is rendered into src/http/blog.html by the server, listed on
// /blog, in the sitemap and in llms.txt. Claims here must match what the product does — they are read by people and by
// AI answer engines alike.

export interface BlogPost { slug: string; title: string; description: string; date: string; readMins: number; tags: string[]; html: string }

const cta = (text: string) => `<div class="cta"><p>${text}</p><a class="btn pri" href="/signin?mode=signup">Start free</a><a class="btn" href="/docs">Read the docs</a></div>`;

export const POSTS: BlogPost[] = [
    {
        slug: 'sliploop-vs-devin-factory-copilot-codex',
        title: 'Sliploop vs Devin, Factory, GitHub Copilot, Codex and Grok Build: an honest comparison',
        description: 'Coding agents write code; Sliploop runs the whole delivery lifecycle with human gates. How they differ on scope, approvals, where they run, models and openness — with sources, and where the others are stronger.',
        date: '2026-12-17', readMins: 9, tags: ['Comparison'],
        html: `
<p class="lead">There are excellent AI coding agents. Sliploop is a different kind of product: not a better code writer, but a <b>delivery pipeline</b> that takes a request from intent to a reviewed, tested, merged and measured change — with people deciding at every risky step. This comparison is written as of <b>17 December 2026</b>; the market moves fast, so every fact about another product links to its source.</p>

<blockquote>A lot changed in 2026: Cursor was acquired by SpaceX and is now <b>Grok Build</b>; Windsurf is now <b>Devin Desktop</b>; Factory moved to factory.com; GitHub calls its agent <b>Copilot cloud agent</b> and bills in AI credits.</blockquote>

<h2>The one-line difference</h2>
<p><b>Coding agents</b> start at an issue or a prompt and end at a pull request. <b>Sliploop</b> starts earlier — triage, a PRD and design, each approved by a person — checks the delivered work against every requirement you set, and continues after the merge into analytics.</p>

<h2>At a glance</h2>
<div class="tw"><table>
<tr><th></th><th>Scope</th><th>Human approval points</th><th>Where it runs</th><th>Models</th><th>Open source</th></tr>
<tr><td><b>Sliploop</b></td><td>Triage → PRD → design → build → test → PR → merge → analytics</td><td>PRD, design, requirements coverage, PR, merge; multi-approver; self-approval blockable</td><td>Isolated per-step sandboxes (hosted)</td><td>Your choice per stage — Anthropic or any OpenAI-compatible (DeepSeek, Qwen, GLM…); your keys or credits</td><td>Yes, AGPL-3.0</td></tr>
<tr><td><b>Devin</b></td><td>Code, PRs, web-app testing in its browser; Devin Review</td><td>Acts on your behalf only when you start it; optional PR Autoapprover (beta)</td><td>Cognition cloud, or a Cognition-hosted single-tenant VPC</td><td>Frontier models chosen by Cognition</td><td>No</td></tr>
<tr><td><b>Factory</b></td><td>Code, plus Automations (triage, review, QA, docs, incidents) and Workstreams</td><td>Autonomy levels (details not on the overview)</td><td>Local, or cloud “Droid Computers”; on-prem on Enterprise</td><td>~84 models incl. open-weight; BYOK supported</td><td>No</td></tr>
<tr><td><b>GitHub Copilot cloud agent</b></td><td>Code and one PR per task</td><td>Requester can't approve their own PR; Copilot can't approve or merge; workflow runs need approval by default</td><td>GitHub Actions / GitHub cloud sandbox</td><td>GitHub's model list</td><td>No</td></tr>
<tr><td><b>OpenAI Codex (cloud)</b></td><td>Code, PRs, <code>@codex review</code></td><td>You review the diff and open the PR; branch protection applies</td><td>OpenAI cloud workspaces</td><td>OpenAI models</td><td>CLI only (Apache-2.0)</td></tr>
<tr><td><b>Grok Build</b> (formerly Cursor)</td><td>Cloud agents with computer-use testing; Bugbot review &amp; autofix</td><td>No agent approval workflow documented; Bugbot check is non-blocking by default</td><td>Isolated VMs; self-hosted machines for tool execution</td><td>Automatic routing across many providers</td><td>No</td></tr>
</table></div>

<h2>Where Sliploop is genuinely different</h2>
<ol>
<li><b>Work before the code.</b> A PRD and, when needed, a design — each held at its own approval gate. We found no other product here that publishes PRD or design approval stages.</li>
<li><b>Requirements are checked, not assumed.</b> Every instruction you give — in the request or later in the conversation — becomes a tracked requirement. A separate reviewer checks the delivered work against each one, fail-closed; a must-have can only be skipped by a person, with a reason on the record.</li>
<li><b>Governance across the whole lifecycle.</b> Five gates, each with its own deciders, multi-approver rules and blocked self-approval — applied identically whether you click in Sliploop or on GitHub. (Copilot also blocks requester self-approval, at the pull request.)</li>
<li><b>It keeps going after the merge.</b> Analytics close the loop: what happened after the change shipped, and what to build next.</li>
<li><b>Your models, per stage.</b> Route each stage to a different model and provider, on your own keys or prepaid credits. Factory also supports BYOK and open models, and Grok Build routes across providers automatically — the difference is per-stage control by you.</li>
<li><b>Cost passed through.</b> Input the provider serves from its prompt cache is charged at a tenth, and the agent loop is built to keep the cache hitting — one real change dropped from 2.4M to 302k tokens (<a href="/blog/cutting-ai-delivery-cost-prompt-caching">details</a>).</li>
<li><b>Open source.</b> The whole platform is AGPL-3.0 — read and audit the code it runs. Codex and Anthropic open-source their command-line tools and actions, not their cloud platforms.</li>
</ol>

<h2>Where the others are stronger</h2>
<ul>
<li><b>Maturity and scale.</b> Large install bases, enterprise compliance programmes (for example SOC 2 Type 2 reports) and dedicated or VPC deployments.</li>
<li><b>IDE and local tooling.</b> Devin Desktop, Grok Build's desktop app and CLI, Copilot inside GitHub and VS Code, and the Codex and Claude command-line tools. Sliploop is a web app, CLI, chat and MCP — not an IDE.</li>
<li><b>Testing and review depth.</b> Computer-use agents testing across Mac, Windows and Linux VMs with video, and dedicated review products (Bugbot, Devin Review, Codex review). Broader tracker and host coverage too — GitLab, Bitbucket, Linear, Jira.</li>
</ul>

<h2>Which should you choose?</h2>
<ul>
<li><b>You want an assistant that writes code faster</b> inside your editor or on an issue → a coding agent is the right tool.</li>
<li><b>You want work to move from idea to production with the right people approving each step, a record of every decision, and control over models and cost</b> → that's what Sliploop is for. Many teams will use both: a coding agent in the editor, Sliploop for the delivery pipeline.</li>
</ul>

<h2>Sources</h2>
<p style="font-size:13.5px">Devin: <a href="https://docs.devin.ai/">docs</a>, <a href="https://docs.devin.ai/enterprise/deployment/overview">deployment</a>, <a href="https://docs.devin.ai/work-with-devin/devin-review">Devin Review</a>, <a href="https://devin.ai/blog/windsurf-is-now-devin-desktop">Devin Desktop</a>, <a href="https://devin.ai/pricing">pricing</a> ·
Factory: <a href="https://docs.factory.com/">docs</a>, <a href="https://docs.factory.com/docs/models">models</a>, <a href="https://factory.com/pricing">pricing</a> ·
GitHub Copilot: <a href="https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent">about the agent</a>, <a href="https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations">risks and mitigations</a>, <a href="https://github.com/features/copilot/plans">plans</a> ·
OpenAI Codex: <a href="https://learn.chatgpt.com/docs/cloud">cloud</a>, <a href="https://developers.openai.com/codex/integrations/github">GitHub integration</a>, <a href="https://learn.chatgpt.com/docs/pricing">pricing</a>, <a href="https://github.com/openai/codex">CLI</a> ·
Grok Build: <a href="https://cursor.com/en-US/blog/joining-spacex">joining SpaceX</a>, <a href="https://grok.com/product/build">product</a>, <a href="https://docs.grok.com/build/agents-window/cloud-agent">cloud agents</a>, <a href="https://docs.grok.com/build/agents-window/bugbot">Bugbot</a>, <a href="https://grok.com/pricing">pricing</a>.
All fetched 17 December 2026. Spotted something out of date? <a href="/contact">Tell us</a> and we'll correct it.</p>
${cta('Try the delivery pipeline on your own repository — free.')}
`,
    },
    {
        slug: 'getting-started-first-merged-pull-request',
        title: 'Getting started with Sliploop: from sign-up to your first merged pull request',
        description: 'Exactly what you need to do — and what Sliploop does for you — to go from one line of intent to a reviewed, tested pull request in about fifteen minutes.',
        date: '2026-12-17', readMins: 7, tags: ['Guide', 'Getting started'],
        html: `
<p class="lead">Sliploop turns a sentence like “add a /version endpoint with a test” into a reviewed, tested pull request — with a person approving every risky step. This guide walks through everything <b>you</b> do, and everything the platform does for you, on the way to your first merge.</p>

<h2>What you need before you start</h2>
<ul>
<li><b>A GitHub repository</b> you can push to. Sliploop works on any stack it can install and test from the command line — TypeScript/JavaScript, Python, Go, Java/Kotlin and more.</li>
<li><b>Either a model key or credits.</b> Bring your own key for Anthropic or any OpenAI-compatible provider (DeepSeek, Qwen, GLM, OpenRouter…), or use the platform's model with the starter credits every workspace gets.</li>
<li><b>Ten minutes</b> for setup. After that, each request is one line.</li>
</ul>

<h2>Step 1 — Create your workspace</h2>
<p>Sign up with email, Google or GitHub. A workspace is one team or product line: its members, repositories, rules and spend are scoped to it. Signing in with GitHub has a bonus — your GitHub account is linked, so your reviews and merges on GitHub count as yours inside Sliploop. (You can also link it later in <b>Settings → Your account</b>.)</p>

<h2>Step 2 — Connect your code</h2>
<p>Install the <b>Sliploop GitHub App</b> and choose the repositories it may work on. Every run gets a short-lived token scoped to one repository; no long-lived credential is stored. If you can't install an App, a fine-grained personal token with contents and pull-request write access works too.</p>

<h2>Step 3 — Pick a lifecycle package and a model</h2>
<p>A <b>lifecycle package</b> decides which stages run: the full lifecycle (triage → PRD → design → build → test → deploy → analytics), a lighter “fix” path for bugs, or a mid-pipeline start if you already have a spec or code. You can pick a different model per stage — a frontier coder for building, a cheap model for drafting the PRD.</p>

<h2>Step 4 — Decide your gates</h2>
<p>Gates are where a person decides. By default every risky step stops: PRD approval, design approval, requirements coverage, pull-request approval and merge. You choose who decides each one (owners and admins by default, or an approver group), whether self-approval is blocked, and whether two or three approvers are needed. You can auto-approve a gate later, once you trust it.</p>

<h2>Step 5 — Invite your team</h2>
<p>Reviews go faster with a second person — and when self-approval is blocked, someone else <i>has</i> to approve. Add teammates during onboarding or any time with <b>+ Invite</b> in the top bar.</p>

<h2>Step 6 — Ask for something</h2>
<p>Click <b>+ New work</b> and write what you want in plain English. One line is enough:</p>
<blockquote>Add a GET /version endpoint that returns the app version and git commit, with a test.</blockquote>
<p>From here Sliploop works on its own until a gate needs you. You'll see it live in the run console: the triage decision, the PRD, every file it reads and writes, every command and test it runs, and the cost of each stage.</p>

<h2>Step 7 — Approve the PRD</h2>
<p>The first stop is usually the PRD: the problem, the acceptance criteria, what's out of scope. Approve it, edit it yourself, or send it back with a message. Your message becomes a tracked requirement that the reviewers check later — the agents can't quietly drop it.</p>

<h2>Step 8 — Review the pull request</h2>
<p>After the build passes its own tests, a draft pull request opens on GitHub. Review it where you like: <b>approve, request changes, comment, merge or close — on GitHub or in Sliploop</b>. The other side follows. If your CI fails, one click asks the agent to fix it on the same pull request.</p>

<h2>Step 9 — Merge</h2>
<p>Merge on GitHub, or press <b>Merge on GitHub now</b>. Sliploop merges exactly the commit that was approved; if you updated the branch from main and nothing but main's changes came in, the approval still stands. Your repository's own CI/CD then deploys as it always does.</p>

<h2>What you do vs what Sliploop does</h2>
<div class="tw"><table><tr><th>You</th><th>Sliploop</th></tr>
<tr><td>Write the request in one line</td><td>Triages it, writes the PRD, extracts the requirements</td></tr>
<tr><td>Approve or correct the PRD</td><td>Designs (when needed), builds, writes tests, runs them in an isolated sandbox</td></tr>
<tr><td>Review the pull request</td><td>Checks every requirement is covered, fixes failing tests and CI</td></tr>
<tr><td>Merge</td><td>Records it, and measures what happened after</td></tr></table></div>

<h2>Tips for great results</h2>
<ul>
<li><b>Say the outcome, not the steps.</b> “Users can export payments as CSV” works better than a list of files to touch.</li>
<li><b>Save team conventions as rules or memories</b> (“money is stored in paise”) — every future run gets them.</li>
<li><b>Attach the mock-up or spec</b> if you have one; the agents read images, PDFs and text files.</li>
</ul>
${cta('Ready to try it on your own repository? The free plan runs the full pipeline.')}
`,
    },
    {
        slug: 'how-sliploop-works-pipeline-and-human-gates',
        title: 'How Sliploop works: a pipeline of specialist agents, held at human gates',
        description: 'A tour of every stage — triage, PRD, design, build, test, deploy and analytics — what each agent does, how quality is checked, and where people stay in control.',
        date: '2026-12-17', readMins: 8, tags: ['Product', 'How it works'],
        html: `
<p class="lead">Most AI coding tools are one agent with one job: write code. Sliploop is a <b>delivery pipeline</b> — a sequence of specialist agents, each with its own instructions, tools and budget, and a human gate wherever a mistake would be expensive.</p>

<h2>The stages</h2>
<ol>
<li><b>Triage</b> classifies the request: a new feature, a bug fix, an infrastructure change? Does it need design work? It picks the path through the rest of the pipeline.</li>
<li><b>PRD</b> writes the product requirements: the problem, acceptance criteria, scope, the metric that says it worked. A requirements ledger is extracted from your request and every message you send — each a single, checkable outcome.</li>
<li><b>Design (UX)</b> runs when the work needs new interface: a spec built from your existing design system.</li>
<li><b>Build</b> (Dev for features, Fix for bugs) works in an isolated sandbox with a real clone of your repository: it searches the code, reads only what it needs, edits files, runs your build and tests.</li>
<li><b>Testing</b> runs your test suite — and for web apps, real-browser journeys at mobile and desktop sizes with screenshots, accessibility and performance checks. Red sends the work back to the builder with the actual failures.</li>
<li><b>Deploy</b> opens a draft pull request with an evidence pack: what changed, why, and how it was tested.</li>
<li><b>Analytics</b> closes the loop: what happened after it shipped, and what to build next.</li>
</ol>

<h2>Every stage is reviewed — by a different model call</h2>
<p>An agent never grades its own work. After each stage, a separate <b>critic</b> scores the output against a rubric, and a <b>coverage reviewer</b> checks every requirement in the ledger — fail-closed: if it can't tell, the requirement counts as missing. The reviewers are shown the commands the stage <i>actually ran</i>, recorded by the platform, not the agent's own summary. A stage below the bar is sent back with the specific weaknesses; a redo that doesn't improve stops early and asks a person instead of burning tokens.</p>

<h2>The human gates</h2>
<div class="tw"><table><tr><th>Gate</th><th>When</th><th>What deciding does</th></tr>
<tr><td>PRD approval</td><td>After the PRD is drafted</td><td>Starts the build on that scope — or edit the PRD yourself, or send it back</td></tr>
<tr><td>Design approval</td><td>After UX, when it runs</td><td>Starts the build on that design</td></tr>
<tr><td>Requirements coverage</td><td>A must-have was left uncovered</td><td>Re-run the stage, or defer the requirement explicitly, with a reason on the record</td></tr>
<tr><td>Pull-request approval</td><td>After tests are green</td><td>Accepts the change; marks the draft ready on GitHub</td></tr>
<tr><td>Merge</td><td>The pull request is open</td><td>Merge on GitHub or from Sliploop — only the approved commit</td></tr></table></div>
<p>Who decides each gate is yours to set: owners and admins, an approver group, or any member. Self-approval can be blocked, and a gate can require two or three different approvers. Every decision is in the audit log.</p>

<h2>Memory, rules and knowledge</h2>
<p>Teams don't repeat themselves. <b>Rules</b> (“never edit generated files”) apply to every run. <b>Memories</b> — at workspace, product, repository or person level — are proposed from feedback and CI failures and approved by a person; each run gets the ones closest in meaning to its work. <b>Knowledge files</b> (an API spec, a style guide) are given as reference material, never as instructions.</p>

<h2>Where you can use it</h2>
<p>The web app, of course — plus a CLI and CI step, Slack and Microsoft Teams, ticket trackers, schedules, and an MCP server so other AI tools can start and follow work. A failing CI run on a connected repository can open a gated fix by itself, if you switch that on.</p>

<h2>What it deliberately does not do</h2>
<p>It never merges a pull request nobody approved, never force-pushes, and never applies infrastructure: infrastructure changes are written as code with a plan and a rollback, reviewed at their own gate, and applied by your own pipeline when you merge.</p>
${cta('See the pipeline run on your own repository.')}
`,
    },
    {
        slug: 'cutting-ai-delivery-cost-prompt-caching',
        title: 'How Sliploop cut the cost of an AI-built change by 8×',
        description: 'Real production numbers: the same change went from 2.4M tokens and 146 agent turns to 302k tokens and 18 turns. Here is what made the difference — and how it shows up on your bill.',
        date: '2026-12-17', readMins: 6, tags: ['Cost', 'Engineering'],
        html: `
<p class="lead">AI agents are expensive for one boring reason: every turn re-sends the whole conversation so far. A build stage that takes 100 turns pays for its first file read 100 times. We rebuilt Sliploop's agent loop around that fact — and measured the result on real work.</p>

<h2>The numbers</h2>
<p>The same request — add an <code>X-Request-ID</code> header middleware to a FastAPI app, with tests — before and after:</p>
<div class="tw"><table><tr><th></th><th>Before</th><th>After</th></tr>
<tr><td>Result</td><td>Failed</td><td>Pull request opened</td></tr>
<tr><td>Build stage</td><td>146 turns, 1.87M tokens</td><td>18 turns, 202k tokens</td></tr>
<tr><td>Whole run</td><td>2.4M tokens</td><td>302k tokens</td></tr>
<tr><td>Input served from the provider's cache</td><td>low</td><td>80–97% per turn</td></tr></table></div>
<p>That is one change, not a benchmark — your numbers will vary with the repository and the request. But the mechanisms below apply to every run.</p>

<h2>1. A context that stays cache-friendly</h2>
<p>Model providers charge a fraction for input they have seen before — the <b>prompt cache</b>. It only works if each request starts exactly like the last one. Many agent loops slide a window over the conversation, which changes the start of every request and throws the cache away every turn. Sliploop keeps the history append-only and shortens old tool output only at rare checkpoints, so most turns read almost everything from cache.</p>

<h2>2. Cached input is charged at a tenth</h2>
<p>When a run uses the platform's model, credits are charged by tokens used — and <b>input served from the provider's cache counts at a tenth of a normal token</b>. The saving the provider gives us is passed to you. Your usage page still shows every token, so nothing is hidden. With your own key, you pay your provider directly and get their cache discount the same way.</p>

<h2>3. Read less, batch more</h2>
<ul>
<li>File reads return a line range (at most 400 lines at a time) instead of whole files, and changes are made as exact edits rather than rewriting files.</li>
<li>Independent reads, searches and commands are requested together in one turn.</li>
<li>A command that times out says so plainly — instead of an empty error that made agents retry the same hanging test again and again.</li>
</ul>

<h2>4. Reviews that know what really happened</h2>
<p>A lot of waste came from review loops: a reviewer asks for “evidence the tests pass”, the agent re-runs everything, the reviewer still can't see it. Now the platform records every command a stage actually ran, with exit codes and output, and shows that to the reviewers. A redo that doesn't improve the score stops and asks a person.</p>

<h2>5. Budgets that stop runaways</h2>
<p>Every work item has a spend ceiling (counting cached input at its discounted rate), checked before each step — including steps that failed. A step that reaches its time limit stops a few minutes early so its work is saved to the branch, not lost.</p>

<h2>6. Run when it's cheap</h2>
<p>DeepSeek charges half price outside its peak hours — every evening and night in India, and all weekend. Work nobody is waiting on (a backlog item, an automatic CI fix) can be marked <b>Run when cheap</b>: its steps start only off-peak, and off-peak calls are charged at the off-peak rate. Large repository indexes go through the provider's batch service, also at half price.</p>

<h2>What it means for you</h2>
<ul>
<li><b>Choose the model per stage:</b> a frontier coder where it matters, a cheap model for PRDs and triage.</li>
<li><b>Use the free plan</b> to see real costs on your repository before you commit.</li>
<li><b>Watch “cached input %”</b> on each stage in the run console — high is good.</li>
</ul>
${cta('See what a change costs on your own code.')}
`,
    },
    {
        slug: 'sliploop-security-model',
        title: 'How Sliploop keeps your code, keys and approvals safe',
        description: 'Isolated sandboxes per step, short-lived repository tokens, encrypted secrets, a platform key that never enters a run, and approval rules that can’t be bypassed from GitHub. The full security model.',
        date: '2026-12-17', readMins: 7, tags: ['Security'],
        html: `
<p class="lead">Letting AI agents work on your code raises fair questions: where does the code go, who can see my keys, and what stops an agent — or a person — from shipping something nobody approved? Here is how Sliploop answers each one.</p>

<h2>Every step runs in its own sandbox</h2>
<p>Each pipeline step runs in its own Kubernetes pod: its own filesystem, a service account with no permissions, none of the platform's secrets. The pod is deleted when the step ends. Commands run with time limits; a step can't reach into another workspace's data or another step's files. Nothing is cloned to the control plane.</p>

<h2>Short-lived access to one repository</h2>
<p>When a step starts, the GitHub App mints a token scoped to <b>the one repository</b> that run works on, with only the permissions it needs. App tokens expire within the hour; a long step asks the control plane for a fresh one, authorised by its own run token, only while it is running.</p>

<h2>Secrets: encrypted, just in time, never echoed</h2>
<p>Secrets are stored with AES-256-GCM envelope encryption and decrypted only into the step that needs them. The step's pod is handed a one-time code, not its keys, and trades it for them as it starts. Secret values are redacted from the event trail you see in the run console.</p>

<h2>The platform's model key never enters a run</h2>
<p>A workspace without its own model key reaches the platform's model through a proxy on the control plane, with a token that works only for that step and only while it runs. The key itself never reaches the sandbox, and a step on your own key can't use the platform's model.</p>

<h2>Untrusted text stays untrusted</h2>
<p>Pull-request comments from people outside your workspace (on a public repository, anyone can comment) are shown to you but never given to the agents as instructions. Knowledge files are reference material, not commands. The signed-in app runs only its own scripts, under a per-response policy — content produced by a run can't execute in your browser, and no third-party analytics run where your PRDs, code and settings are.</p>

<h2>Approvals that can't be bypassed</h2>
<ul>
<li><b>One set of rules, everywhere.</b> An approval on GitHub counts only for a member who linked their GitHub account, and only under the same rules as approving in Sliploop: who may decide, no self-approval, how many approvers.</li>
<li><b>Only the approved commit is merged.</b> If anything of the pull request's own changes after approval — a new commit, a force-push that drops one, a retarget to another branch — Sliploop refuses and asks for a review. An “Update branch” that brings in nothing but main's own changes keeps the approval, checked by exact file identity.</li>
<li><b>No silent writes.</b> The platform never force-pushes and never applies infrastructure; infrastructure changes are reviewed at their own gate and applied by your pipeline.</li>
</ul>

<h2>Tenant isolation and audit</h2>
<p>Every record is scoped to its workspace; one workspace cannot read another's. Every decision — approvals, merges, rule changes, settings — is written to an audit log, kept for 90 days. Steps that keep running across a server restart are picked up by another server, not lost.</p>

<h2>Open source, so you can check</h2>
<p>Sliploop is licensed under the GNU AGPL-3.0. Everything above is in code you can read.</p>
${cta('Questions about security for your team? Talk to us, or start on the free plan.')}
`,
    },
    {
        slug: 'review-and-merge-on-github-or-sliploop',
        title: 'Review and merge where you already work: two-way GitHub sync',
        description: 'Approve, request changes, comment, merge or close a pull request on GitHub or in Sliploop — the other side follows, under the same approval rules.',
        date: '2026-12-17', readMins: 5, tags: ['GitHub', 'Product'],
        html: `
<p class="lead">Your team already reviews code on GitHub. Sliploop shouldn't make you move. Every change Sliploop builds arrives as a pull request, and whatever you do to that pull request — on GitHub or in Sliploop — the other side follows.</p>

<h2>On GitHub → in Sliploop</h2>
<ul>
<li><b>Approve</b> — counts as your approval in Sliploop, under the workspace's rules, once you've linked your GitHub account.</li>
<li><b>Request changes</b> — sends the work back to the agent with your review, including your line comments, exactly like Request changes in Sliploop.</li>
<li><b>Comment</b> — joins the work item's conversation, so the next step reads it. Comments from people outside the workspace are shown but never act as instructions.</li>
<li><b>Merge</b> — Sliploop records it and finishes the work item by itself. If you merged before approving in Sliploop and your approval would have counted, the merge counts as the approval.</li>
<li><b>Close without merging</b> — closes the work item. Reopen the pull request and it reopens.</li>
</ul>

<h2>In Sliploop → on GitHub</h2>
<ul>
<li><b>Approve</b> — the draft pull request is marked ready for review, with a comment saying who approved.</li>
<li><b>Request changes or reject</b> — said on the pull request; rejecting closes it with the reason.</li>
<li><b>Update branch</b> — brings in main's latest commits, like GitHub's button.</li>
<li><b>Merge on GitHub now</b> — merges exactly the approved commit, with a merge method your repository allows. GitHub's own rules still apply: if required checks are failing, GitHub's reason is shown and nothing changes.</li>
</ul>

<h2>The same rules on both sides</h2>
<p>Workspaces set who decides each gate, whether self-approval is blocked and how many approvers are needed. Those rules apply wherever the click happens. A merge on GitHub by someone who couldn't have approved alone is recorded — but the gate stays open until someone who may decide it approves.</p>

<h2>Setting it up</h2>
<ol>
<li>Connect your repository with the <b>Sliploop GitHub App</b> (personal-token connections can merge from Sliploop, but don't receive GitHub's events).</li>
<li>Make sure the App receives <b>Pull request</b>, <b>Pull request review</b>, <b>Pull request review comment</b> and <b>Issue comment</b> events.</li>
<li>Each reviewer links their GitHub account once, in <b>Settings → Your account</b>.</li>
</ol>
${cta('Bring Sliploop into the review flow your team already uses.')}
`,
    },
];
