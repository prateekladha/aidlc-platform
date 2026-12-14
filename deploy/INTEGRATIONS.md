# Switching on the optional integrations

The platform runs without any of these: email + password sign-in and a pasted GitHub token both work on a
bare deployment. Each integration below is **off by default**, and turning one on never needs a code change:
store its secrets in the vault, then flip one repo variable and redeploy. The app reads the synced Secret
from mounted files, so it switches on within a couple of minutes — no restart.

Order matters: **secrets first, then the variable.** The deploy waits for an enabled integration's Secret to
sync, so enabling one whose vault secrets are missing makes that deploy time out.

| Integration | What it enables | Secrets (in the vault) |
|---|---|---|
| GitHub App | "Install the GitHub App" onboarding, short-lived repo-scoped run tokens, "Continue with GitHub" | `AIDLC_GITHUB_APP_ID` `AIDLC_GITHUB_APP_SLUG` `AIDLC_GITHUB_APP_KEY` `AIDLC_GITHUB_CLIENT_ID` `AIDLC_GITHUB_CLIENT_SECRET` `AIDLC_GITHUB_WEBHOOK_SECRET` |
| Google sign-in | "Continue with Google" | `GOOGLE_OAUTH_CLIENT_ID` `GOOGLE_OAUTH_CLIENT_SECRET` |
| Per-run pods | every run in its own Kubernetes pod | none — one RBAC apply (below) |

`GET /v1/auth/providers` and `GET /healthz` tell you what a running deployment has switched on.

## 1. GitHub App (one command, one click)

```bash
node scripts/github-app-setup.mjs --base https://<your-aidlc-host>          # add --org <org> to own it from an org
```

Your browser opens GitHub with the app pre-filled — permissions (contents + pull requests: write, metadata +
email: read), the callback URL, the webhook, and "request user authorization during installation". Click
**Create GitHub App**. The script receives the app's id, private key, client secret and webhook secret from
GitHub and writes them straight to the vault (nothing is printed). Then switch it on:

```bash
gh variable set AIDLC_ENABLE_GITHUB_APP --body true
gh workflow run deploy.yml --ref main
```

**CI auto-fix (failed build → gated fix).** Apps created with the current script also subscribe to the
`workflow_run` event and can read Actions. An app created before 14 Dec 2026 needs both added by hand:
GitHub → the app's settings → *Permissions & events* → Repository permissions → **Actions: Read-only**, and
Subscribe to events → **Workflow run**; then accept the new permission on the installation. Workspaces opt
in under Settings → Governance. Without the app, CI can still call `node sliploop.mjs run --from=ci` with a
workspace API key.

Why "request user authorization during installation" matters: the `installation_id` GitHub puts in the
redirect URL can be forged. The platform only attaches an installation to a workspace after the GitHub user
who just authorized is shown to have access to that installation.

## 2. Google sign-in (a few minutes in the Google Cloud console)

Google has no API for this step.

1. Google Cloud console → **APIs & Services → Credentials → Create credentials → OAuth client ID**.
2. Application type **Web application**. Authorized redirect URI: `https://<your-aidlc-host>/auth/google/callback`
3. Store the two values (each command prompts with hidden input):

```bash
scripts/vault-put.sh GOOGLE_OAUTH_CLIENT_ID
scripts/vault-put.sh GOOGLE_OAUTH_CLIENT_SECRET
gh variable set AIDLC_ENABLE_GOOGLE_SIGNIN --body true
gh workflow run deploy.yml --ref main
```

If the OAuth consent screen is in "Testing", only the test users you list can sign in; publish it to open it up.

## 3. Per-run pods (the isolation boundary)

The chart already deploys with `sandbox.provider: k8s-job`. The control plane needs permission to launch a
run's Job, and the CI deployer (bound to the built-in `edit` role) cannot grant it — so it is applied once
by a cluster admin:

```bash
kubectl apply -n aidlc -f deploy/k8s/rbac.yaml
```

Until then nothing breaks: a run that cannot start a pod falls back to the process sandbox and its event
trail says so (`sandbox.fallback`). After it, each run:

- gets its own pod, filesystem and (permission-less, token-less) service account
- mounts exactly one Secret — its own job — and none of the control plane's secrets
- is non-root, cannot escalate, has all capabilities dropped, a memory limit and a hard deadline
- is deleted, with its Secret, the moment the run ends

Honest limits: this is container isolation (a shared kernel), not a microVM. The chart ships a
NetworkPolicy that confines run pods to DNS, the control plane and the public internet, but it is only
enforced where the cluster's network plugin implements NetworkPolicy — flannel on its own does not.

## 4. Optional settings

| Setting | What it does |
|---|---|
| `APP_PUBLIC_BASE_URL` | The public https URL. Used for links in Slack/Teams notifications, invitations and the CLI. |
| `AIDLC_PLATFORM_ADMINS` | Comma-separated emails of operators who can read walkthrough requests (Settings → Platform). |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Switches on credit top-ups (Settings → Billing). Without them the wallet only has starter credits. |
| `AIDLC_TEAM_PLAN_INR` | Price of the Team plan for 30 days. With the Razorpay keys set, workspaces can buy it in Settings → Billing; without it the plan says "contact us". |
| `AIDLC_FREE_RUNS_PER_DAY` | Daily cap on new work items for the free plan (default 20). |
| `AIDLC_LEADS_WEBHOOK_URL` | A Slack or Teams webhook that is told when someone requests a walkthrough. |
| `AIDLC_PLATFORM_MODEL`, `AIDLC_PLATFORM_CRITIC_MODEL`, `AIDLC_PLATFORM_MODEL_BASE_URL` | The model a workspace WITHOUT its own key runs on, and its endpoint. Default: `AIDLC_OPENAI_COMPAT_MODEL` / `AIDLC_OPENAI_COMPAT_BASE_URL`. Such runs reach the model through the control plane's proxy — the platform key never enters a run's sandbox. |
| `AIDLC_ARTIFACT_TTL_DAYS`, `AIDLC_ARTIFACT_MAX_MB` | How long, and how much, test evidence (screenshots, video) is kept per workspace. Default 30 days, 500 MB. |
| `AIDLC_INDEX_ON_CONNECT` | `0` stops the repository context index being built when a repository is connected (its first run builds it instead). |
| `AIDLC_DEV_SHARED_GIT_TOKEN` | Local development only: `1` lets every workspace fall back to the process's own `GITHUB_TOKEN`. Never set this on a shared deployment. |
| `AIDLC_STARTER_CREDITS` | Credits a new workspace starts with (default 50,000). |

**New product (repository creation).** For the platform to create repositories in an organisation, the
GitHub App needs *Repository permissions → Administration: Read and write*, and the organisation must accept
it. Without that, the New product screen tells the user to create the empty repository themselves.

`AIDLC_PLATFORM_ADMINS`, `AIDLC_TEAM_PLAN_INR` and `AIDLC_FREE_RUNS_PER_DAY` are not secrets: set them as repository
variables of the same name (`gh variable set AIDLC_PLATFORM_ADMINS --body you@example.com`) and the deploy
workflow passes them to the app.

**Credits and the platform model key.** A workspace without its own model key runs on the platform's key
(`AIDLC_OPENAI_COMPAT_API_KEY`) and is debited credits; such a run is refused once its wallet is empty.

**GitHub Issues intake and repository creation.** Apps created with the current setup script request
*Issues: Read-only* (+ the *Issues* event) and *Administration: Read and write*. On an app created earlier,
add them under the app's *Permissions & events* and accept the change on each installation.

**Browser tests.** The image now carries Chromium (about 1.5 GB larger). Nothing to configure.

**Slack, Teams, Linear, Jira, metric sources.** Workspaces set these up themselves under Settings → Integrations.

**Slack (details).** Workspaces set this up themselves under Settings → Integrations (an incoming webhook for
notifications; a slash command + signing secret to start runs). Nothing is needed at the deployment level.

## Checking it worked

```bash
curl -s https://<host>/healthz              # → "sandbox": "k8s-job (fallback: process)"
curl -s https://<host>/v1/auth/providers    # → which sign-in buttons are live
kubectl -n aidlc get externalsecret         # aidlc-github / aidlc-google appear (SecretSynced) once enabled
```

Then start a run and watch `kubectl -n aidlc get pods -w`: an `aidlc-run-…` pod appears for the run and is
gone when it finishes. The run's Activity feed shows which sandbox it executed in.

## Trying everything with nothing configured

```bash
npm run demo        # http://localhost:8787
```

A scripted engine and local stand-ins for GitHub and Google: sign in with either provider, install the
"GitHub App", pick a repository and watch a run — no accounts, keys or network involved.

## Retrieval by meaning (optional)

The repository index ranks files by keyword. To also rank by meaning, point the control plane at any
OpenAI-compatible embeddings endpoint: `AIDLC_EMBEDDINGS_BASE_URL`, `AIDLC_EMBEDDINGS_MODEL`,
`AIDLC_EMBEDDINGS_API_KEY` (Helm: `app.extraEnv`; keep the key in the vault). What is sent: each indexed
file's path, first comment and symbol names — never file contents — and each work item's text. Vectors stay
on the control plane; sandboxes receive only a ranked list of paths. Changing the model re-embeds everything.

Default provider: Voyage `voyage-code-3`. In production: store the key in the vault as
`<prefix>AIDLC_EMBEDDINGS_API_KEY`, THEN set the repo variable `AIDLC_ENABLE_EMBEDDINGS=true` and deploy.
A key with no URL or model set means Voyage; set `AIDLC_EMBEDDINGS_BASE_URL` + `AIDLC_EMBEDDINGS_MODEL`
for any other OpenAI-compatible provider.
Mistral: `AIDLC_EMBEDDINGS_BASE_URL=https://api.mistral.ai/v1`, `AIDLC_EMBEDDINGS_MODEL=codestral-embed`
(use `codestral-embed`, not `mistral-embed`: only the former can be shortened without losing quality).

## GitHub App permissions

Repository: Contents (write), Pull requests (write), Metadata (read), Actions (read), Issues (read),
Administration (write). Account: Email addresses (read). Organisation: **Members (read)** — used once, when
someone connects GitHub, to confirm they may create repositories in that organisation. Without it, "New
product" is refused for organisation accounts (existing repositories are unaffected).

## Jira: signed deliveries

Settings → Integrations → Jira shows a URL and a secret. Preferred: register the webhook in Jira with the
plain URL and paste the secret into Jira's "Secret" field — Jira then signs each delivery
(`X-Hub-Signature`). The URL that carries the secret as `?token=` still works for older setups.
