# Sliploop — autonomous software delivery, held at a human gate

Sliploop turns a plain-English request — *"add a health-check endpoint with a test"* — into a **reviewed pull
request**. A pipeline of specialist AI agents writes the spec, the design, the code and the tests, runs them
in isolation, and **stops for a human to approve every step that matters**. Nothing merges on its own.

It's a multi-tenant platform: a team connects a repository, brings their own model key, describes a change,
and watches a governed pipeline produce a PR they stay in control of.

## How it works

```mermaid
flowchart LR
    Intent --> PRD --> UX --> Dev --> Test --> Deploy --> Analytics
    Analytics -. proposes the next change .-> PRD
```

Each stage is run by a specialist agent and **held at a human gate** where it's risky (approve the spec,
confirm the merge, authorize the deploy). A fail-closed critic checks each stage before you ever see it, and
every decision lands on an append-only audit trail. Analytics reads production and proposes the next change —
a loop, not a line.

## Status

- **Live** on Kubernetes (HTTPS): marketing site, sign-in, onboarding, and a run console that produces real,
  human-gated pull requests.
- **Engine proven end-to-end** — a plain-English intent produced a draft PR (new endpoint + a regression
  test) and held at the merge gate; nothing was force-pushed.
- **Every run is isolated** — a run never executes in the control plane. It is handed, as a self-contained
  job, to its own Kubernetes pod (own filesystem, a service account with no permissions, none of the
  platform's secrets), reports back over a run-scoped token, and is deleted when it ends.
- **GitHub App onboarding** — install the app, pick from the repositories you granted it, and each run gets
  a short-lived token scoped to that one repository. Sign in with Google or GitHub, or email + password.
- **Gates that hold** — the pipeline stops at the PRD, pull-request and merge gates and waits for a person.
  Each human action is one step in a fresh sandbox; the work item's state and its branch are persisted and
  picked back up. Restricted gates can need an owner/admin, 1–3 different approvers, and no self-approval.
- **Talk to it** — message a stage, answer its questions, edit the PRD yourself, revise a stage and re-run
  everything after it, defer a requirement on the record.
- **Workspace rules, a model per stage, lifecycle packages** — configured in Settings; an append-only audit
  log records who did what.
- **Run from anywhere** — web console, `sliploop` CLI, REST API (`POST /v1/runs`), CI (a failed workflow run
  can open a gated fix by itself), a Slack slash command, an MCP server (`/mcp`), schedules, and production
  signals (`POST /v1/signals`). Slack and Teams channels are told when a person is needed.
- **Start anywhere** — bring your own PRD and design, or your own code on a branch; attach reference files.
- **Closes the loop** — your product reports metrics (`POST /v1/metrics`); Analytics tracks them against
  their targets, attributes cost, and proposes the next change back onto the PRD gate.
- **Screens** — Tasks, Run console, PRD studio, Auto-fix, Analytics, New product (creates the repository),
  Settings (team, models, governance, rules, schedules, integrations, API keys, billing, audit log).
  See `/docs` on a running instance, including what is not built.
- **Multi-tenant control plane** — strict tenant isolation at the data layer, envelope-encrypted secrets
  (injected just-in-time, destroyed with the run), usage metering and prepaid-credit billing, persisted on a
  managed cloud database.
- **CI/CD** — protected `main`, PR-gated CI (typecheck + tests + chart lint + image build), auto-deploy on
  merge.

## What's interesting technically

- **Governance that holds** — fail-closed verifiers on money- and migration-touching changes, a requirements
  (EARS) coverage gate, RBAC approvers, an append-only audit. Nothing grades its own work.
- **Any model, per stage** — bring your own key; route a frontier coder to Dev and a cheap model to the
  critic. Admins can cap spend per stage.
- **Tenant isolation by construction** — a tenant context can only ever touch its own data; cross-tenant
  reads return nothing, and creates are stamped server-side.
- **Secrets never persist** — AES-256-GCM envelope encryption at rest, decrypted just-in-time into a run,
  and redacted from the run's event trail.
- **A forged install can't steal a repo** — GitHub's `installation_id` arrives in a URL anyone can edit, so
  an installation is attached to a workspace only after the GitHub user who authorized is shown to have
  access to it.

## Quick start

```bash
npm install
npm run demo    # the whole product on http://localhost:8787 — scripted engine, stand-in GitHub/Google,
                # nothing to configure: sign in, install the "GitHub App", run a pipeline
npm test        # typed, zero-network test suite (HTTP routes, SSO, GitHub App, both sandboxes)
npm run build   # tsc --noEmit (strict)
npm start       # the real control plane (in-memory store unless a database is configured)
```

Turning on the GitHub App, Google sign-in and per-run pods on a real deployment:
[deploy/INTEGRATIONS.md](deploy/INTEGRATIONS.md).

## Stack

TypeScript / Node · managed cloud database · Helm on Kubernetes · External Secrets → cloud vault ·
Traefik + cert-manager for HTTPS · GitHub Actions CI/CD.

---

*Status: early, actively built. The security-critical core (tenant isolation, secrets, gating, per-run
isolation) is real and tested. Run isolation is container-level (one pod per run); microVM isolation is a
typed seam on the roadmap.*

## License

Sliploop is free software, released under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0-only). You may use, study, modify and self-host it. If you run a modified version as a network
service, you must make your modified source available to its users under the same license.

Copyright © 2026 Prateek Ladha and contributors.
