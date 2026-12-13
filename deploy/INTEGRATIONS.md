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
