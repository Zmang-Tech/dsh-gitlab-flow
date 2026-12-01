# Mock GitLab test infrastructure

Dependency-free fixtures for integration-testing the Host half of the **dsh-gitlab-flow** DSH plugin
against a real-looking GitLab REST/Web API. Everything runs in one Node process, listens only on
`127.0.0.1`, and stays in memory.

| File | Purpose |
|---|---|
| [`mock-gitlab.mjs`](./mock-gitlab.mjs) | In-memory GitLab server: web login (CSRF + session cookie), PAT/cookie API auth, project, pipelines, jobs, traces, artifacts, merge requests, merge, deterministic scenario engine, request log. |
| [`helpers.mjs`](./helpers.mjs) | `createRepo()` temp git repo fixture (initial commit + local bare `origin`), `waitFor()` polling helper. |
| [`mock-gitlab.test.mjs`](./mock-gitlab.test.mjs) | `node:test` suite covering login, auth, project, MR + pipeline, ticks, artifacts, merge and request-log assertions. |
| [host-flow.test.mjs](./host-flow.test.mjs) | End-to-end Host workflow tests: smoke → commit/push → MR → CI tests → build → auto-merge; smoke failure, CI failure + continue, retry-and-resume, manual build, auto-merge off, merge gating, MR-gated CI visibility, allow_failure gating, origin mismatch, PAT/blank-secret auth, workspace detection and branch switching, and the four registered Fetch routes. |
| [client/](./client) | Dependency-free client contract harness: stubs React and the Host bridge, checks both slot registrations, locale parity and renders every key board state. |

No npm packages, no outbound network calls, Node 18+ (uses global `fetch` only inside the test).

```bash
node --test tests/mock-gitlab.test.mjs tests/host-flow.test.mjs
```

## Quick start

```js
import { startMockGitLab } from './mock-gitlab.mjs';
import { createRepo } from './helpers.mjs';

const mock = await startMockGitLab({ scenario: 'success' }); // user 'dev', password 'secret', PAT 'mock-pat'
try {
  // Point the plugin under test at mock.url.
  // Web login:  GET mock.url/users/sign_in  -> form token + _gitlab_session cookie
  // API auth:   PRIVATE-TOKEN: mock-pat     (or the logged-in _gitlab_session cookie)
  const repo = createRepo();
  try {
    mock.state.setHeadSha(repo.headSha()); // optional: make the MR head sha match the local commit
    // ... run the plugin ...
  } finally {
    repo.cleanup();
  }
} finally {
  await mock.close();
}
```

`startMockGitLab(options)` resolves to:

```js
{
  url,            // 'http://127.0.0.1:<port>'
  host,           // '127.0.0.1'
  port,           // bound port
  state,          // in-memory state + assertion helpers (see below)
  options,        // resolved mock options
  server,         // node:http Server
  mock,           // the createMockGitLab() core
  setScenario(name), getScenario(), reset(),
  tick(count = 1), // deterministic pipeline advancement (see "Driving ticks")
  close()         // Promise<void>, idempotent, destroys keep-alive sockets
}
```

`createMockGitLab(options)` builds the same core **without listening** (useful to embed in an
existing test server):

```js
const mock = createMockGitLab({ scenario: 'test-fail' });
const server = await mock.listen({ port: 0 }); // or: http.createServer(mock.handleRequest)
```

## Options

```js
await startMockGitLab({
  port: 0,                 // 0 = pick a free port
  host: '127.0.0.1',       // bind host
  scenario: 'success',     // see scenarios below
  user: 'dev',             // web login + PAT username
  password: 'secret',      // web login password
  name: 'Dev User',        // display name (default: title-cased user)
  token: 'mock-pat',       // accepted PRIVATE-TOKEN
  tokens: [],              // extra accepted tokens
  tickOnRead: false,       // true = each GET touching pipelines/jobs/MRs advances one tick
  autoCreatePipeline: true,// create an MR pipeline automatically
  projectId: 42,
  projectPath: 'group/demo',
  defaultBranch: 'main',
  baseUrl: 'http://127.0.0.1:0', // used for web_url fields before listen; start() rewrites it
});
```

## Authentication

### Web password login (what the plugin's `login` action does)

1. `GET /users/sign_in`
   - `200 text/html`
   - contains `<meta name="csrf-token" content="...">` and
     `<input type="hidden" name="authenticity_token" value="...">` (same value),
   - `Set-Cookie: _gitlab_session=<random>; Path=/; HttpOnly; SameSite=Lax`.
2. `POST /users/sign_in` with `Content-Type: application/x-www-form-urlencoded`:
   `user[login]=dev&user[password]=secret&authenticity_token=<token>`
   - success → `302 Location: /` + the session cookie (session is now logged in),
   - bad password → `200 text/html` containing `Invalid Login or password`,
   - bad/missing CSRF token → `422 text/html` containing `Invalid authenticity token`.
3. Any `/api/v4/*` request with `Cookie: _gitlab_session=<session-id>` is authenticated.

CSRF validation is session-bound but deliberately lenient: any token issued by a previous
`GET /users/sign_in` is accepted, so a stateless client can POST the form without replaying the
cookie and still receive a usable session cookie.

### API tokens

Send `PRIVATE-TOKEN: mock-pat` (`Authorization: Bearer mock-pat` also works). Wrong token, no
credentials, or a stale session all produce:

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json; charset=utf-8

{"message":"401 Unauthorized"}
```

`GET /api/v4/user` (either auth mode) returns `{ id: 1, username: "dev", name: "Dev User", web_url }`.

## Routes

### Web

| Method | Path | Behaviour |
|---|---|---|
| GET | `/users/sign_in` | Login HTML + CSRF token + `_gitlab_session` cookie. |
| POST | `/users/sign_in` | Form login; `302 /` on success, `200` + `Invalid Login or password` on failure. |
| POST | `/users/sign_out` | Clears the session (minor extra). |
| GET | `/` | `302 /users/sign_in` when anonymous, dashboard HTML when authenticated. |

### API (`/api/v4/*`, authenticated)

| Method | Path | Notes |
|---|---|---|
| GET | `/user` | `{id, username, name, web_url, ...}`. |
| GET | `/version` | `{version:"17.0.0-mock", revision:"mock"}` (extra). |
| GET | `/projects` | One-element project list; supports `search`, `per_page`, `page`. |
| GET | `/projects/:id` | `:id` = `42` **or** URL-encoded `group%2Fdemo` (also `group/demo`). Returns `id:42`, `path_with_namespace:"group/demo"`, `name:"demo"`, `web_url`, `default_branch:"main"`, `avatar_url:null`. |
| GET | `/projects/:id/pipelines` | Newest first. Filters: `ref`, `status`, `source`, `sha`, `scope`/`scope[]`; `per_page`/`page`. |
| GET | `/projects/:id/pipelines/:pid` | `id,iid,status,source,ref,sha,web_url,created_at,updated_at,...`. |
| GET | `/projects/:id/pipelines/:pid/jobs` | `per_page=100` supported; jobs ordered `functional-test`, `full-test`, `build`. |
| GET | `/projects/:id/pipelines/:pid/test_report` | Empty report (extra). |
| POST | `/projects/:id/pipelines/:pid/retry` | Resets failed/skipped jobs to pending under the **current** scenario; `201`. |
| POST | `/projects/:id/pipelines/:pid/cancel` | Cancels active jobs (extra). |
| POST | `/projects/:id/pipeline` | Creates a pipeline for `{ref, sha?}`; attaches to a matching open MR (extra). |
| GET | `/projects/:id/jobs` | All project jobs, newest first; `scope[]` filters (extra). |
| GET | `/projects/:id/jobs/:jid` | Single job (extra). |
| GET | `/projects/:id/jobs/:jid/trace` | `text/plain; charset=utf-8`, **ANSI colour codes + multi-line log**. Content tracks job status. |
| POST | `/projects/:id/jobs/:jid/cancel` | Mutates job → `canceled` (skips the rest) and returns the job. |
| POST | `/projects/:id/jobs/:jid/retry` | Mutates job → `pending`, pipeline running, returns the job. |
| POST | `/projects/:id/jobs/:jid/play` | Manual job → `running`; returns the job. `400` for non-manual jobs. |
| GET | `/projects/:id/jobs/:jid/artifacts` | Real ZIP bytes, `application/zip`, `Content-Disposition: attachment; filename="artifacts.zip"`. `404` when the job has no artifacts. |
| GET | `/projects/:id/jobs/:jid/artifacts/*path` | One artifact file (`build/info.txt`, `build/version.txt`, `job.log`, `metadata.gz`) with `Content-Disposition: attachment; filename="..."`. |
| POST | `/projects/:id/merge_requests` | Body `{source_branch, target_branch, title, remove_source_branch?}` → `201` MR (iids from 1). Auto-creates + attaches a pipeline unless scenario `no-pipeline` / `autoCreatePipeline:false`. Duplicate open MR for same source+target → `409` (real GitLab behaviour). |
| GET | `/projects/:id/merge_requests` | Filters: `state` (`opened`/`merged`/`closed`/`all`), `source_branch`, `target_branch`, `iids[]`; paginated. |
| GET | `/projects/:id/merge_requests/:iid` | Includes `state`, `sha`, `detailed_merge_status`, `merge_status`, `has_conflicts`, `pipeline`, `head_pipeline`, `diff_refs`, `web_url`. |
| PUT | `/projects/:id/merge_requests/:iid` | Updates title/description/target branch (extra). |
| GET | `/projects/:id/merge_requests/:iid/pipelines` | All pipelines attached to the MR. |
| POST | `/projects/:id/merge_requests/:iid/pipelines` | Creates + attaches a pipeline (extra; handy for `no-pipeline`). |
| PUT | `/projects/:id/merge_requests/:iid/merge` | Body `{sha?}`. Sets `state:"merged"` + `merged_at` and returns the MR. `405 {"message":["405 Method Not Allowed"]}` when the MR is not `opened`, `sha` mismatches, or the MR has conflicts. |

Job payloads include all fields the Host contract needs:

```js
{
  id, status, stage, name, ref, tag: false,
  when, manual, allow_failure, duration, queued_duration,
  started_at, finished_at, web_url,
  artifacts: [{file_type, size, filename, file_format}], // build job: archive/trace/metadata
  artifacts_file: {filename: "artifacts.zip", size} | null,
  commit: {id, short_id, title}, pipeline: {id, iid, ...}, runner, failure_reason
}
```

All generated timestamps are ISO-8601. They use a **virtual monotonic clock** (at least one second
between successive generated timestamps) so `created_at < updated_at` deterministically.

## Scenarios

Set at startup with `scenario: '...'`, switch later with `mock.setScenario(name)`
(`setScenario` also resets the "first pipeline" counter). `SCENARIOS` is exported.

| Scenario | Behaviour |
|---|---|
| `success` | Every job succeeds; `build` uploads artifacts. |
| `test-fail` | **First** pipeline under the scenario: `functional-test` fails, `full-test` skipped, `build` skipped → pipeline `failed`. Later pipelines succeed. |
| `build-fail` | Functional/full stages pass, `build` fails. Recovery requires switching scenario. |
| `manual-build` | Tests pass; `build` becomes a `manual` job and the pipeline status becomes `manual` until played. `play` → `running`, then succeeds. |
| `flaky` | Same first-pipeline failure as `test-fail`, but meant for retry/push flows: `mock.state.push()` (or a manual pipeline creation) yields a succeeding second pipeline and updates the MR head pipeline/sha. |
| `no-pipeline` | New MRs have `pipeline: null`, `head_pipeline: null`, `/pipelines` = `[]`. Attach one later with `mock.state.attachPipeline(iid)` (simulates a pipeline appearing after the Host's 120s wait) or `POST /merge_requests/:iid/pipelines`. |
| `merge-conflict` | MRs are created with `detailed_merge_status: "conflict"`, `has_conflicts: true`, `merge_status: "cannot_be_merged"`; `PUT .../merge` → `405`. Pipelines still run normally. |

Stage layout is fixed:

```
functional: functional-test, full-test
build:      build
```

### Driving ticks / failures (deterministic — no timers)

There is **no wall-clock advancement**. Two equivalent ways to move CI:

1. **Manual tick (default, recommended):** `mock.state.tick(n = 1)` /
   `mock.tick(n)` advances **every active pipeline by at most one job-state transition** and
   returns the number of transitions applied. Inspect with `mock.state.getPipeline(id)`.
2. **Read-driven:** start with `tickOnRead: true` and each `GET` whose path touches
   `pipelines`/`jobs`/`merge_requests` advances the state machine once before answering. Useful
   when the Host under test only polls.

A `success` pipeline takes 5 ticks: finish `functional-test` → start `full-test` → finish
`full-test` → start `build` → finish `build` (pipeline becomes `success`; build artifacts appear).
`manual-build` reaches `manual` after 4 ticks; after `play` one more tick finishes it.

Helpers:

```js
mock.state.tick(5);                                   // advance all active pipelines
mock.state.runPipelineToCompletion(pipelineId);       // tick until terminal (or manual); returns pipeline
mock.state.getPipeline(id);                           // internal pipeline {status, jobs:[...]}
mock.state.getMergeRequest(iid);
mock.state.getJob(jobId);

// failure recovery ("developer fixed it"):
mock.state.setScenario('success');
mock.state.retryPipeline(pipelineId);                 // re-plans from current scenario, statuses -> pending
mock.state.runPipelineToCompletion(pipelineId);       // -> success

// a second push (flaky / new pipeline):
mock.state.push();                                    // new head sha + pipeline for every open MR
mock.state.push({ sha: 'f'.repeat(40), branch: 'dsh/flow-demo' });

// no-pipeline scenario: pipeline appears later
mock.state.attachPipeline(mrIid);

// alignment with the fixture repo:
mock.state.setHeadSha(repo.headSha());                // future MRs use this as sha
```

Note on retries: pipeline/job retry re-evaluates the scenario plan from the **current** scenario, so
`setScenario('success')` then retry simulates "the fix made CI green". Retrying while still in a
failing scenario deterministically fails again.

## Request log, counters and fixtures

Every request (web and API) is appended to `state.requests`:

```js
{
  method: 'POST',
  path: '/api/v4/projects/42/merge_requests',   // raw pathname (percent-encoding preserved)
  query: { per_page: '100' },                   // repeated keys become arrays
  body: { source_branch: 'dsh/flow-demo' },     // parsed JSON / form object (null when empty)
  auth: { mode: 'private-token' | 'session' | 'none', valid, username, token?, sessionId? },
  status: 201,                                  // response status (set after dispatch)
  at: '2026-01-01T00:00:00.000Z',
  durationMs: 1
}
```

Assertion helpers:

```js
mock.state.requestsFor({ method: 'POST', path: '/users/sign_in' });
mock.state.requestsFor({ pathIncludes: '/jobs', query: { per_page: '100' } });
mock.state.requestsFor({ authMode: 'session' });
mock.state.requestsFor({ body: { source_branch: 'dsh/flow-demo' } });
mock.state.countRequests({ method: 'GET' });
mock.state.clearRequests();
```

`state.counters` tracks: `requests, apiRequests, webRequests, unauthorized, loginAttempts, logins,
loginFailures, projectsFetched, projectsListed, pipelinesCreated, pipelinesFetched, pipelinesRetried,
pipelinesCanceled, pipelinesListed, jobsListed, jobsFetched, jobActions, tracesFetched,
artifactsDownloaded, artifactsUploaded, mergeRequestsCreated, mergeRequestsListed,
mergeRequestsFetched, merges, rejectedMerges, pushes, ticks, csrfTokensIssued, sessionsIssued`.
Unexpected handler errors are recorded in `state.errors` (the test suite asserts this stays empty).

`mock.state.reset()` (also `mock.reset()`) clears pipelines, MRs, requests, sessions, counters and
restores the configured scenario; the listener keeps running and the PAT keeps working.

### `createRepo()` from `helpers.mjs`

```js
const repo = createRepo();
repo.dir          // work tree
repo.remoteDir    // local bare 'origin' repo (already pushed: main)
repo.run(['status', '--short']);               // sync execFileSync git, returns stdout
repo.commitFile('src/feature.txt', 'content');  // add + commit, returns new HEAD sha
repo.headSha(); repo.currentBranch(); repo.status();
repo.cleanup();   // rm -rf temp tree
```

`waitFor(predicate, { timeoutMs = 5000, intervalMs = 25 })` is a small polling helper for
Host-side async work.

## How a plugin Host test should use the mock

1. Start the mock and point the plugin connection settings at `mock.url`
   (`serviceUrl`/`baseUrl`), `projectPath: 'group/demo'`, password login `dev`/`secret` or
   `PRIVATE-TOKEN: mock-pat`. `repoUrl` may be the mock URL (`.../group/demo.git`) or the local
   bare repo from `createRepo().remoteDir`.
2. Use `createRepo()` for real local git operations; if the Host verifies the pushed commit sha
   against the MR sha, call `mock.state.setHeadSha(repo.headSha())` **before** MR creation.
3. Run the workflow action. Drive CI from the test loop:
   `while (!terminal(mock.state.getPipeline(id))) mock.state.tick();` — or start the mock with
   `tickOnRead: true` so the Host's own polling advances CI.
4. Assert on API results (jobs/artifacts/MR) and on `mock.state.requests` for exact Host calls
   (e.g. that it authenticated with the session cookie, called `.../jobs/:id/trace`, and merged
   with the MR sha).
5. Exercise failure paths by choosing the scenario, then flipping to `success` + `retryPipeline`
   (or `push`) to simulate a fix. `waitFor` is handy for Host background tasks.
6. Always `await mock.close()` in `finally` (it destroys keep-alive sockets; safe to call twice).

### Limitations / intentional simplifications

- One in-memory project (`group/demo`, id `42`); no groups/namespaces API, no branch/repo object
  API (git itself is handled by the local fixture repo), no HTTPS/TLS.
- No approvals, discussions, labels or runners: merge only checks state, conflicts and sha.
- `no-pipeline` never creates a pipeline by itself; use `attachPipeline`/`POST .../pipelines`.
- A duplicate open MR for the same source/target branch returns `409` (real GitLab behaviour).
- Pagination is basic (`per_page` ≤ 100, `page`); responses include the `X-Total`, `X-Page`,
  `X-Per-Page`, `X-Total-Pages`, `X-Next-Page`, `X-Prev-Page` headers.
- Request log `path` preserves percent-encoding (`/api/v4/projects/group%2Fdemo`); API routing
  decodes segments.

## Test suite

```bash
$ node --test tests/mock-gitlab.test.mjs
✔ mock GitLab: web login, cookie auth, project, MR, pipeline ticks, artifacts and request log
✔ mock GitLab: test-fail scenario fails the first pipeline, then retry succeeds after setScenario
✔ mock GitLab: flaky scenario fails the first MR pipeline, second push pipeline succeeds
✔ mock GitLab: manual-build scenario exposes a manual build job that runs after POST play
✔ mock GitLab: merge-conflict MR rejects merge, no-pipeline MR can attach a pipeline later
✔ mock GitLab: tickOnRead advances on GET, Bearer token works, reset clears everything
ℹ tests 6
ℹ pass 6
ℹ fail 0
```

The suite covers: GET/POST web login (meta + hidden CSRF token, HttpOnly `Path=/` cookie, bad
password 200 HTML), cookie-authenticated `/api/v4/user`, PAT auth, 401 shape, URL-encoded project
lookup, MR creation with auto pipeline, deterministic ticking to `success`, full job payload fields,
ANSI trace, ZIP artifact bytes + content-disposition, artifact file, MR `pipeline`/`head_pipeline`,
merge + duplicate-merge 405, request-log/counter assertions, all scenarios, tick-driven reads and
`reset()`.

### Cross-check against the real Host plugin

This mock was additionally exercised by the workspace's Host-side integration scripts
(`scratch-host/integration.mjs`, `integration-fail.mjs`, `integration-edge.mjs`,
`routes-integration.mjs`), which drive the actual `dsh-gitlab-flow` `WorkflowEngine` against it. All
pass: password login → push/MR → CI ticks (`tickOnRead: true`) → build artifacts → auto merge,
`test-fail` + `setScenario('success')` recovery, `manual-build`, no-auto-merge, smoke failure,
artifact/log/action/merge Host routes.

