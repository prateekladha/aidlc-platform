// The public REST API, described as OpenAPI 3.1. Served at GET /v1/openapi.json. A test walks every path and method
// here against the running server, so this document cannot list a route that does not exist.

const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [String(c), { $ref: `#/components/responses/E${c}` }]));
const idParam = { name: 'id', in: 'path', required: true, description: 'The run (work item) id, e.g. `wi_abc123`.', schema: { type: 'string', pattern: '^wi_[A-Za-z0-9_]+$' } };
const json = (schema: unknown, description = 'OK') => ({ description, content: { 'application/json': { schema } } });
const body = (schema: unknown, required = true) => ({ required, content: { 'application/json': { schema } } });
/** Who may call an operation: a personal access token (with the scope), a signed-in session, and — for some — a workspace key. */
const sec = (scope: string, key: boolean) => [{ personalAccessToken: scope ? [scope] : [] }, ...(key ? [{ workspaceApiKey: [] }] : [])];

export function openApiDocument(base: string): Record<string, unknown> {
    const op = (o: { id: string; summary: string; description?: string; scope?: string; key: boolean; params?: unknown[]; body?: unknown; ok: Record<string, unknown>; errs: number[]; tags: string[] }) => ({
        operationId: o.id, summary: o.summary, ...(o.description ? { description: o.description } : {}), tags: o.tags,
        security: sec(o.scope || '', o.key), ...(o.scope ? { 'x-required-scope': o.scope } : {}), 'x-workspace-key-allowed': o.key,
        ...(o.params ? { parameters: o.params } : {}), ...(o.body ? { requestBody: o.body } : {}),
        responses: { ...o.ok, ...errors(...o.errs, 401, 429) },
    });
    return {
        openapi: '3.1.0',
        info: {
            title: 'Sliploop API', version: '1.0.0',
            description: [
                'Start, follow and decide Sliploop runs from your own tools.',
                '',
                '**Authentication** — `Authorization: Bearer <token>`:',
                '- **Personal access token** (`pat.…`, Settings → Your account): acts as you, with your role. Scopes: `runs:read`, `runs:write` (start, message, answer, cancel), `gates:decide` (approve, reject, merge). Every gate rule, the self-approval block and approver counts apply exactly as in the console.',
                '- **Workspace API key** (`ak.…`, Settings → API keys): for CI and scripts. Starts and reads runs only — it never answers, messages, cancels or decides a gate.',
                '- **OAuth** access tokens are for the MCP endpoint (`/mcp`) only; see the authorization server metadata at `/.well-known/oauth-authorization-server`.',
                '',
                '**Errors** are `{"error":{"code","message"}}`. **Rate limit**: 120 requests a minute per token (429 with `Retry-After`). The free plan\'s daily limit on new runs is a 429 with code `daily_limit`.',
            ].join('\n'),
        },
        servers: [{ url: base }],
        tags: [{ name: 'Runs' }, { name: 'Gates' }, { name: 'Workspace' }],
        paths: {
            '/v1/me': { get: op({ id: 'getMe', summary: 'Who this token is (any valid token, whatever its scopes)', tags: ['Workspace'], key: true, ok: { 200: json(ref('Me')) }, errs: [] }) },
            '/v1/repos': { get: op({ id: 'listRepos', summary: 'Connected repositories', tags: ['Workspace'], scope: 'runs:read', key: true, ok: { 200: json({ type: 'object', properties: { repos: { type: 'array', items: ref('Repo') } }, required: ['repos'] }) }, errs: [403] }) },
            '/v1/runs': {
                get: op({ id: 'listRuns', summary: 'List runs, newest first', tags: ['Runs'], scope: 'runs:read', key: true,
                    params: [
                        { name: 'status', in: 'query', schema: { type: 'string' }, description: 'Comma-separated statuses (`queued`, `running`, `paused`, `awaiting_gate`, `awaiting_input`, `deploying`, `verifying`, `measuring`, `failed`, `done`, `closed`) or groups (`waiting`, `progress`).' },
                        { name: 'repo', in: 'query', schema: { type: 'string' }, description: '`owner/name` of a connected repository.' },
                        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
                        { name: 'cursor', in: 'query', schema: { type: 'string' }, description: '`nextCursor` from the previous page.' },
                    ],
                    ok: { 200: json({ type: 'object', properties: { runs: { type: 'array', items: ref('RunSummary') }, nextCursor: { type: ['string', 'null'] } }, required: ['runs', 'nextCursor'] }) }, errs: [400, 403] }),
                post: op({ id: 'startRun', summary: 'Start a run', tags: ['Runs'], scope: 'runs:write', key: true,
                    description: 'Send `Idempotency-Key` to make a retry safe: the same key within 24 hours returns the same run (with `Idempotent-Replayed: true`).',
                    params: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 200 } }],
                    body: body(ref('StartRun')), ok: { 201: json(ref('Started'), 'Started (or replayed)') }, errs: [400, 403, 409, 422] }),
            },
            '/v1/runs/{id}': { get: op({ id: 'getRun', summary: 'A run, its gate and pending questions', tags: ['Runs'], scope: 'runs:read', key: true, params: [idParam], ok: { 200: json(ref('Run')) }, errs: [403, 404] }) },
            '/v1/runs/{id}/events': { get: op({ id: 'getRunEvents', summary: 'The run\'s event trail (JSON, or live as Server-Sent Events)', tags: ['Runs'], scope: 'runs:read', key: true,
                description: 'JSON by default. With `Accept: text/event-stream` (or `?stream=1`) the response is a live SSE stream: each event is `data: <event JSON>`; the stream ends with `event: idle` once nothing is running and everything was sent.',
                params: [idParam, { name: 'after', in: 'query', schema: { type: 'integer', default: -1 }, description: 'Only events with `n` greater than this.' }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000, default: 500 } }, { name: 'stream', in: 'query', schema: { type: 'string', enum: ['1'] } }],
                ok: { 200: { description: 'Events', content: { 'application/json': { schema: ref('Events') }, 'text/event-stream': { schema: { type: 'string' } } } } }, errs: [403, 404] }) },
            '/v1/runs/{id}/gate': { post: op({ id: 'decideGate', summary: 'Approve or reject the open gate', tags: ['Gates'], scope: 'gates:decide', key: false,
                description: 'Decided as the token\'s person, under the workspace\'s rules: who may decide the gate, the self-approval block, and how many approvers it needs (an approval that is not yet enough answers 200 with `pending`).',
                params: [idParam], body: body({ type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'reject'] }, note: { type: 'string', maxLength: 2000 } }, required: ['decision'] }),
                ok: { 200: json(ref('ActionResult'), 'Approval recorded; more approvers needed'), 202: json(ref('ActionResult'), 'Decided; the pipeline continues') }, errs: [400, 403, 404, 409] }) },
            '/v1/runs/{id}/answers': { post: op({ id: 'answerQuestions', summary: 'Answer the questions the run is waiting on', tags: ['Runs'], scope: 'runs:write', key: false, params: [idParam],
                body: body({ type: 'object', properties: { answers: { type: 'array', items: { type: 'string', maxLength: 4000 }, minItems: 1 } }, required: ['answers'] }), ok: { 202: json(ref('ActionResult')) }, errs: [400, 403, 404, 409] }) },
            '/v1/runs/{id}/messages': { post: op({ id: 'sendMessage', summary: 'Send a message to the current stage (it re-runs with it)', tags: ['Runs'], scope: 'runs:write', key: false, params: [idParam],
                body: body({ type: 'object', properties: { text: { type: 'string', minLength: 2, maxLength: 8000 } }, required: ['text'] }), ok: { 202: json(ref('ActionResult')) }, errs: [400, 403, 404, 409] }) },
            '/v1/runs/{id}/cancel': { post: op({ id: 'cancelRun', summary: 'Stop any running step and close the run', tags: ['Runs'], scope: 'runs:write', key: false,
                description: 'Allowed for the person who started the run, or a workspace owner, admin or approvals manager.', params: [idParam],
                body: body({ type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } }, false), ok: { 200: json(ref('ActionResult')) }, errs: [400, 403, 404, 409] }) },
            '/v1/runs/{id}/merge': { post: op({ id: 'mergePullRequest', summary: 'Merge the approved pull request on GitHub', tags: ['Gates'], scope: 'gates:decide', key: false,
                description: 'Only at the merge-confirmation gate, by someone who could confirm it alone. GitHub\'s own rules (checks, reviews, conflicts) still apply.', params: [idParam],
                ok: { 202: json(ref('ActionResult')) }, errs: [400, 403, 404, 409] }) },
            '/v1/openapi.json': { get: { operationId: 'getOpenApi', summary: 'This document', tags: ['Workspace'], security: [], responses: { 200: json({ type: 'object' }) } } },
        },
        components: {
            securitySchemes: {
                personalAccessToken: { type: 'http', scheme: 'bearer', bearerFormat: 'pat.<workspace>.<id>.<secret>', description: 'A personal access token. Acts as its person; limited to its scopes.' },
                workspaceApiKey: { type: 'http', scheme: 'bearer', bearerFormat: 'ak.<workspace>.<id>.<secret>', description: 'A workspace API key. Starts and reads runs only.' },
            },
            responses: Object.fromEntries([[400, 'The request is not valid'], [401, 'No valid token'], [403, 'Not allowed (role, gate rule, scope, or a workspace key)'], [404, 'No such run in this workspace'], [409, 'Not now (a step is running, no open gate, the run is closed)'], [422, 'Idempotency-Key reused with a different body'], [429, 'Too many requests, or the free plan\'s daily limit (`daily_limit`)']]
                .map(([c, d]) => [`E${c}`, { description: d, content: { 'application/json': { schema: ref('Error') } } }])),
            schemas: {
                Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string', examples: ['not_found', 'insufficient_scope', 'daily_limit'] }, message: { type: 'string' } }, required: ['code', 'message'] } }, required: ['error'] },
                Me: { type: 'object', properties: {
                    user: { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' }, name: { type: ['string', 'null'] }, role: { type: 'string', enum: ['owner', 'admin', 'manager', 'member'] } } },
                    workspace: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
                    auth: { type: 'object', properties: { type: { type: 'string', enum: ['personal_access_token', 'oauth', 'workspace_api_key', 'session'] }, scopes: { type: 'array', items: { type: 'string' } }, tokenId: { type: ['string', 'null'] }, expiresAt: { type: ['string', 'null'] }, canDecideGates: { type: 'boolean' } } } } },
                Repo: { type: 'object', properties: { id: { type: 'string' }, fullName: { type: 'string' }, defaultBranch: { type: 'string' }, connectedAt: { type: 'string', format: 'date-time' } } },
                StartRun: { type: 'object', properties: { intent: { type: 'string', minLength: 10, maxLength: 20000, description: 'What to build or fix.' }, repo: { type: 'string', description: '`owner/name` (or just `name`); defaults to the newest connected repository.' }, title: { type: 'string', maxLength: 120 }, source: { type: 'string', enum: ['api', 'cli', 'ci', 'mcp'] } }, required: ['intent'] },
                Started: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' }, repo: { type: 'string' }, url: { type: 'string' } }, required: ['id', 'status', 'repo', 'url'] },
                Gate: { type: ['object', 'null'], properties: {
                    kind: { type: 'string', examples: ['prd_approval', 'design_approval', 'coverage_review', 'pr_approval', 'merge_confirmation', 'deploy_approval', 'rollback'] }, stage: { type: 'string' }, summary: { type: 'string' }, openedAt: { type: ['string', 'null'] },
                    whoMayDecide: { type: ['string', 'null'] }, youMayDecide: { type: 'boolean', description: 'This token can decide it now (its person is allowed, and it has gates:decide).' },
                    approvals: { type: 'object', properties: { required: { type: 'integer' }, have: { type: 'array', items: { type: 'string' } } } } } },
                Questions: { type: ['object', 'null'], properties: { stage: { type: 'string' }, askedAt: { type: 'string' }, questions: { type: 'array', items: { type: 'string' } } } },
                RunSummary: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['queued', 'running', 'paused', 'awaiting_gate', 'awaiting_input', 'deploying', 'verifying', 'measuring', 'failed', 'done', 'closed'] }, stage: { type: ['string', 'null'] },
                    gate: { type: ['object', 'null'], properties: { kind: { type: 'string' }, stage: { type: 'string' }, summary: { type: 'string' } } }, repo: { type: ['string', 'null'] }, source: { type: 'string' }, prUrl: { type: ['string', 'null'] }, costTokens: { type: 'integer' }, createdAt: { type: 'string' }, updatedAt: { type: 'string' }, url: { type: 'string' } } },
                Run: { allOf: [ref('RunSummary'), { type: 'object', properties: { gate: ref('Gate'), questions: ref('Questions'), closed: { type: ['object', 'null'] }, path: { type: 'array', items: { type: 'string' } } } }] },
                Events: { type: 'object', properties: { events: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' }, type: { type: 'string' }, seq: { type: 'integer' }, at: { type: 'string' }, payload: {} } } }, last: { type: 'integer' }, more: { type: 'boolean' }, active: { type: 'boolean' } } },
                ActionResult: { type: 'object', properties: { ok: { type: 'boolean' }, pending: { type: 'integer', description: 'Approvals still needed.' }, run: ref('Run') }, required: ['ok'] },
            },
        },
    };
}
