# dsh-gitlab-flow — Host/Client API contract (v1)

All browser requests are same-origin `fetch()` calls under `/api/gitlab-flow/...` and are served by
exactly four Host routes registered through `ctx.connection.fetch.register`. Authentication is the
browser's existing DSH cookie; the plugin never sees or returns it.

## Routes

### `GET /api/gitlab-flow/state`

Returns the complete board snapshot. Query: `?refresh=1` forces a GitLab refresh (otherwise a
1.5 s server cache may be used).

```json
{ "ok": true, "value": Snapshot }
```

### `POST /api/gitlab-flow/action`

Body: `{ "action": string, "payload": object }`. Returns:

```json
{ "ok": true, "value": { "message": "已保存", "snapshot": Snapshot } }
```

or on failure `{ "ok": false, "error": { "code": "auth-failed", "message": "..." } }` (HTTP 200;
client checks `ok`). Actions:

| action | payload | result |
|---|---|---|
| `login` | `{ repoUrl, serviceUrl?, projectPath?, username, password?, token?, insecureTls?, repoPath?, targetBranch?, smokeCommand? }` | validates + persists credentials and connection config, returns snapshot |
| `logout` | `{}` | clears stored credentials |
| `save_settings` | `{ repoPath, targetBranch, sourceBranch, branchPrefix, smokeCommand, smokeTimeoutMs, functionalStages, fullStages, buildStage, buildJobName, autoMerge, autoPlayBuild, insecureTls, pollIntervalMs, ciTimeoutMs, commitMessage }` | saves non-secret config |
| `test_connection` | same shape as `login` minus persistence requirement | returns project info, does not save |
| `refresh` | `{}` | invalidates cache, returns snapshot |
| `pick_workspace` | `{ path? }` | opens the Host native directory chooser when `path` is absent, saves the picked git toplevel, returns `{ workspace, snapshot }` |
| `inspect_workspace` | `{ path }` | validates and saves a typed local directory, detects the origin URL |
| `refresh_workspace` | `{}` | re-reads Git state/branches |
| `switch_branch` | `{ branch }` | `git checkout` a local branch or create a tracking branch; returns `{ branch, workspace, snapshot }` |
| `select_pipeline` | `{ pipelineId }` | selects a pipeline for the Jobs board |
| `start_flow` | `{}` | starts the full workflow (see below) |
| `continue_flow` | `{}` | continues after `awaiting-fix` |
| `abort_flow` | `{}` | aborts a running workflow |
| `run_smoke` | `{}` | runs the local smoke command only |
| `job_action` | `{ jobId, operation: "cancel"\|"retry"\|"play" }` | GitLab job action |
| `retry_pipeline` | `{ pipelineId }` | retries failed jobs of a pipeline |
| `merge_mr` | `{ iid, sha? }` | merges the merge request |
| `artifact_info` | `{ jobId }` | returns artifact entries of one job |

### `GET /api/gitlab-flow/log?kind=job&jobId=123&tailBytes=200000`

```json
{ "ok": true, "value": { "kind": "job", "jobId": 123, "status": "running", "text": "...", "truncated": false, "size": 8123 } }
```

For `kind=smoke`, omit `<jobId>` and pass `offset` (byte offset in the in-memory smoke log). Returns
`{ kind:"smoke", text, offset, nextOffset, running, status, exitCode }`.

### `GET /api/gitlab-flow/artifact?jobId=123&path=`

Binary proxy to the GitLab artifact archive (`path` empty) or one artifact file inside the archive.
Responds with `Content-Disposition: attachment; filename="..."`, `Content-Type` from GitLab, and
streams bytes. The board only exposes direct file downloads for the job archive; other artifact
types link to the GitLab job page because GitLab requires the archive-relative path. Errors are JSON
`{ ok:false, error }` when no headers have been sent.

## Snapshot

```ts
interface Snapshot {
  version: 1
  connection: null | {
    baseUrl: string
    username: string
    authMode: 'token' | 'password'
    projectPath: string
    projectId: number
    projectName: string
    webUrl: string
    defaultBranch: string
    avatarUrl: string | null
  }
  project: null | { id: number; pathWithNamespace: string; name: string; webUrl: string; defaultBranch: string }
  workspace: null | {
    path: string
    isGitRepo: boolean
    remoteUrl: string
    repoUrl: string | null        // GitLab web URL derived from origin
    projectPath: string | null
    currentBranch: string | null
    changeCount: number | null
    hasGitlabConfig: boolean      // .gitlab-ci.yml / .gitlab-ci.yaml
    branches: { local: string[]; remote: string[]; all: string[] }
    error: string | null
  }
  config: {
    repoPath: string
    targetBranch: string
    sourceBranch: string          // '' = auto dsh/flow-<timestamp>
    branchPrefix: string
    smokeCommand: string
    smokeTimeoutMs: number
    functionalStages: string[]    // default ["functional","test","tests","unit"]
    fullStages: string[]          // default ["full","integration","e2e"]
    buildStage: string            // default "build"
    buildJobName: string          // '' = first succeeded job in buildStage
    autoMerge: boolean            // default true
    autoPlayBuild: boolean        // default true: play manual build jobs
    insecureTls: boolean
    pollIntervalMs: number
    ciTimeoutMs: number
    commitMessage: string         // '' = auto
  }
  workflow: {
    state: 'idle'|'running'|'awaiting-fix'|'failed'|'succeeded'|'aborted'
    stage: 'idle'|'local'|'smoke'|'commit'|'push'|'mr'|'ci-test'|'build'|'merge'|'done'
    stages: Array<{ id: string; label: string; status: 'pending'|'running'|'passed'|'failed'|'skipped'; detail?: string }>
    message: string
    startedAt: number | null
    updatedAt: number | null
    runId: string | null
    awaitingFix: null | { stage: string; code: string; reason: string }
    branch: string | null
    commitSha: string | null
    mrIid: number | null
    pipelineId: number | null
    events: Array<{ at: number; level: 'info'|'warn'|'error'|'success'; text: string }>
  }
  pipeline: null | {
    id: number
    iid: number
    status: 'created'|'waiting_for_resource'|'preparing'|'pending'|'running'|'success'|'failed'|'canceled'|'skipped'|'manual'|'scheduled'
    source: string
    ref: string
    sha: string
    webUrl: string
    createdAt: string
    updatedAt: string
    stages: Array<{ name: string; status: string; jobs: Job[] }>
    stats: { total: number; success: number; failed: number; running: number; pending: number; manual: number; skipped: number; canceled: number }
  }
  mr: null | {
    iid: number
    title: string
    state: 'opened'|'merged'|'closed'|'locked'
    detailedMergeStatus: string
    mergeStatus: string
    hasConflicts: boolean
    webUrl: string
    sourceBranch: string
    targetBranch: string
    sha: string
    author: string
    createdAt: string
    updatedAt: string
    pipeline: null | { id: number; status: string; webUrl: string; sha: string; ref: string }
  }
  smoke: {
    status: 'idle'|'running'|'passed'|'failed'
    command: string
    startedAt: number | null
    finishedAt: number | null
    exitCode: number | null
    durationMs: number | null
    output: string              // tail, <= 6000 chars
    truncated: boolean
  }
  artifacts: Array<{
    jobId: number; jobName: string; stage: string; status: string
    filename: string; size: number; fileType: string; expireAt: string | null
    webUrl: string
    /** Path inside the job archive; `''` means the job archive itself. */
    path: string
  }>
  recentPipelines: Array<{ id: number; status: string; ref: string; sha: string; source: string; webUrl: string; createdAt: string }>
  diagnostics: Array<{ level: 'info'|'warn'|'error'; message: string; at: number }>
  capabilities: { connected: boolean; canManageJobs: boolean; canMerge: boolean; canStartFlow: boolean }
}

interface Job {
  id: number
  name: string
  stage: string
  status: 'created'|'pending'|'running'|'success'|'failed'|'canceled'|'skipped'|'manual'|'scheduled'
  when: string
  manual: boolean
  allowFailure: boolean
  duration: number | null
  queuedDuration: number | null
  webUrl: string
  startedAt: string | null
  finishedAt: string | null
  artifacts: Array<{ filename: string; size: number; fileType: string; fileFormat: string; expireAt: string | null }>
  artifactsFile: null | { filename: string; size: number }
  hasTrace: boolean
}
```

## Workflow semantics

Stages rendered in `workflow.stages` (order fixed):

1. `local` — 检测工作区改动（`git status`），展示改动文件数
2. `smoke` — 本地沙箱烟测命令
3. `commit` — 提交代码
4. `push` — 推送到远程分支（必要时创建）
5. `mr` — 创建/复用合并请求（仅有 MR 后才看 CI）
6. `ci-test` — 功能测试阶段 + 全量测试阶段全部通过
7. `build` — 构建/出包 Job 成功且产物存在
8. `merge` — 自动合并 MR（`autoMerge` 为真时）
9. `done`

`state` rules:

- `running` while a step is executing.
- `awaiting-fix` when smoke fails, CI test jobs fail/cancel, build fails, or merge is blocked by conflicts/approvals.
  The workflow stops; the agent/user fixes code and calls `continue_flow` (or UI button).
- `succeeded` when all stages pass (merge done or `autoMerge=false` with build passed).
- `aborted` after `abort_flow`; `failed` for non-fixable infrastructure errors (missing repo, auth).

CI visibility: the workflow creates/pushes a branch and a merge request before reading any pipeline.
The Jobs board only shows pipelines that belong to a merge request; without an MR the board shows an
empty state explaining CI requires a merge request (project-level pipelines are deliberately not
shown).

Pipeline detection: after MR creation, poll `merge_requests/:iid` (pipepline/head_pipeline) and
`merge_requests/:iid/pipelines` until a pipeline appears (up to 120 s), then track it until test
stages and build stage settle.

Test pass: every job in `functionalStages` and `fullStages` must be `success`/`skipped`/`manual`
with `allowFailure`, and at least one matching job must exist. Build pass: jobs in `buildStage`
must all succeed (or be playable manual jobs when `autoPlayBuild`), the selected build job
(`buildJobName` or the first with artifacts) must have artifacts. Then auto-merge when
`autoMerge=true` using the MR head sha.

## Job log / ANSI

`/log?kind=job` returns at most `tailBytes` (default 200000, max 1000000) of the job trace. The UI
strips ANSI escape sequences for display and polls every 2 s while the job status is active.

## Security

- GitLab password/token/session cookie live only in `ctx.credentials` record
  `dsh-gitlab-flow/gitlab`; they are never serialized into a response or the state file.
- All GitLab calls are made by the Host. The browser only talks to `/api/gitlab-flow/*`.
- Artifact downloads are proxied by the Host; the browser never receives a GitLab token.
