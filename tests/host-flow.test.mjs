/**
 * Host-half integration tests for dsh-gitlab-flow.
 *
 * These run the real WorkflowEngine against the mock GitLab server and a real
 * temporary git repository with a local bare origin. No network, no user data.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { startMockGitLab } from './mock-gitlab.mjs'
import { createRepo, waitFor } from './helpers.mjs'
import { StateStore } from '../lib/state-store.js'
import { SmokeRunner } from '../lib/smoke.js'
import { WorkflowEngine, evaluatePipeline, normalizeJob, remoteToRepoLocation } from '../lib/workflow.js'
import { normalizeConfig } from '../lib/config.js'
import { apply } from '../index.js'

const TERMINAL = new Set(['succeeded', 'failed', 'awaiting-fix', 'aborted'])

/** Reject values the credential store's lossless-JSON validation refuses. */
function assertJsonLossless(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error('payload holds a value JSON cannot represent')
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number')
  if (Array.isArray(value)) {
    for (const item of value) assertJsonLossless(item)
    return
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) assertJsonLossless(item)
  }
}

/** Build one isolated engine with an in-memory credential record. */
async function createEngine() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glf-test-state-'))
  const store = new StateStore(directory)
  await store.load()
  let record = null
  const credentials = {
    async read() { return record },
    async write(payload) {
      assertJsonLossless(payload)
      record = payload
    },
    async clear() { record = null },
  }
  const smoke = new SmokeRunner({})
  const engine = new WorkflowEngine({ store, credentials, smoke })
  return { engine, store, directory }
}

/** Create a repo with the smoke script and a README change. */
function createChangedRepo({ smokeBody = 'console.log("smoke ok")\nprocess.exit(0)\n', readme = '# changed\n' } = {}) {
  const repo = createRepo()
  fs.writeFileSync(path.join(repo.dir, 'smoke.js'), smokeBody)
  fs.writeFileSync(path.join(repo.dir, 'README.md'), readme)
  return repo
}

/** Log in with password auth and the mock's default project. */
async function login(engine, mock, repo, extra = {}) {
  return engine.login({
    repoUrl: `${mock.url}/group/demo.git`,
    username: 'dev',
    password: 'secret',
    repoPath: repo.dir,
    smokeCommand: 'node smoke.js',
    targetBranch: 'main',
    functionalStages: ['functional'],
    fullStages: ['full'],
    buildStage: 'build',
    autoMerge: true,
    pollIntervalMs: 50,
    ciTimeoutMs: 20000,
    ...extra,
  })
}

/** Poll the engine snapshot until a terminal workflow state is reached. */
async function waitForWorkflow(engine, timeoutMs = 40000) {
  return waitFor(async () => {
    const snapshot = await engine.snapshot(false)
    return TERMINAL.has(snapshot.workflow.state) ? snapshot : undefined
  }, { timeoutMs, intervalMs: 80 })
}

test('host: local smoke -> commit/push -> MR -> CI tests -> build -> auto merge', { timeout: 60000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success', tickOnRead: true })
  const repo = createChangedRepo()
  const { engine } = await createEngine()
  try {
    const loggedIn = await login(engine, mock, repo)
    assert.equal(loggedIn.connection.authMode, 'password')
    assert.equal(loggedIn.connection.projectPath, 'group/demo')

    await engine.startFlow()
    let final = await waitForWorkflow(engine)
    if (final.workflow.state !== 'succeeded') {
      assert.fail(`workflow ${final.workflow.state}: ${final.workflow.events.map(event => event.text).join(' | ')}`)
    }
    // A terminal workflow state can arrive while the board data still comes
    // from the pre-merge 1.5 s cache; force one fresh read before asserting.
    final = await engine.snapshot(true)
    assert.equal(final.workflow.state, 'succeeded')
    assert.equal(mock.state.mergeRequests[0].state, 'merged')
    assert.equal(final.pipeline.status, 'success')
    assert.equal(final.mr.state, 'merged')
    const jobs = final.pipeline.stages.flatMap(stage => stage.jobs)
    const buildJob = jobs.find(job => job.name === 'build')
    assert.ok(buildJob, 'build job is visible on the board')
    assert.equal(buildJob.status, 'success')
    assert.ok(buildJob.artifacts.length > 0 || buildJob.artifactsFile, 'build job exposes artifacts')
    assert.ok(final.artifacts.some(item => item.jobId === buildJob.id))

    const trace = await engine.getJobLog(buildJob.id)
    assert.ok(trace.text.length > 0)
    const artifact = await engine.openArtifact({ jobId: buildJob.id })
    const chunks = []
    for await (const chunk of artifact.stream) chunks.push(chunk)
    assert.ok(Buffer.concat(chunks).length > 0)

    const action = await engine.jobAction(buildJob.id, 'retry')
    assert.match(action.message, /重新运行/)
    assert.ok(mock.state.requests.some(request => /\/jobs\/\d+\/retry$/.test(request.path)))
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: smoke failure parks in awaiting-fix without committing', { timeout: 60000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success', tickOnRead: true })
  const repo = createChangedRepo({ smokeBody: 'console.error("smoke boom")\nprocess.exit(3)\n' })
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo)
    const headBefore = repo.headSha()
    await engine.startFlow()
    const parked = await waitForWorkflow(engine)
    assert.equal(parked.workflow.state, 'awaiting-fix')
    assert.equal(parked.workflow.awaitingFix?.code, 'smoke-failed')
    assert.equal(parked.workflow.stages.find(stage => stage.id === 'smoke').status, 'failed')
    assert.equal(repo.headSha(), headBefore)
    assert.ok(parked.smoke.output.includes('smoke boom'))
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: CI test failure parks, then continue after a push succeeds', { timeout: 90000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'test-fail', tickOnRead: true })
  const repo = createChangedRepo()
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo)
    await engine.startFlow()
    const parked = await waitForWorkflow(engine)
    assert.equal(parked.workflow.state, 'awaiting-fix')
    assert.equal(parked.workflow.awaitingFix?.code, 'ci-test-failed')
    assert.equal(parked.workflow.stages.find(stage => stage.id === 'mr').status, 'passed')
    assert.equal(parked.workflow.stages.find(stage => stage.id === 'ci-test').status, 'failed')

    fs.writeFileSync(path.join(repo.dir, 'README.md'), '# fixed after CI failure\n')
    mock.setScenario('success')
    mock.state.push()
    await engine.continueFlow()
    const done = await waitForWorkflow(engine, 60000)
    if (done.workflow.state !== 'succeeded') {
      assert.fail(`continue workflow ${done.workflow.state}: ${done.workflow.events.map(event => event.text).join(' | ')}`)
    }
    assert.equal(mock.state.mergeRequests[0].state, 'merged')
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: manual build is played; autoMerge=false leaves an open MR that merges manually', { timeout: 90000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'manual-build', tickOnRead: true })
  const repo = createChangedRepo()
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo, { autoMerge: false })
    await engine.startFlow()
    const final = await waitForWorkflow(engine)
    if (final.workflow.state !== 'succeeded') {
      assert.fail(`manual-build workflow ${final.workflow.state}: ${final.workflow.events.map(event => event.text).join(' | ')}`)
    }
    assert.ok(mock.state.requests.some(request => /\/jobs\/\d+\/play$/.test(request.path)), 'manual build job was played')
    assert.equal(final.mr.state, 'opened')
    await engine.mergeMergeRequest(final.mr.iid, final.mr.sha)
    const merged = await engine.snapshot(true)
    assert.equal(merged.mr.state, 'merged')
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: CI is hidden until a merge request exists', { timeout: 60000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success' })
  const repo = createRepo()
  const { engine } = await createEngine()
  try {
    // A project pipeline exists on main, but there is no merge request.
    mock.state.createPipeline({ ref: 'main', attach: false })
    await login(engine, mock, repo)
    const snapshot = await engine.snapshot(true)
    assert.equal(snapshot.mr, null)
    assert.equal(snapshot.pipeline, null)
    assert.deepEqual(snapshot.recentPipelines, [])
    assert.ok(snapshot.connection, 'connection is still shown')
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: allow_failure jobs do not block CI gating', () => {
  const config = normalizeConfig({
    functionalStages: ['functional'],
    fullStages: ['full'],
    buildStage: 'build',
  })
  const jobs = [
    { id: 1, name: 'optional-lint', stage: 'functional', status: 'failed', allow_failure: true },
    { id: 2, name: 'functional-test', stage: 'functional', status: 'success' },
    { id: 3, name: 'full-test', stage: 'full', status: 'success' },
    { id: 4, name: 'build', stage: 'build', status: 'success', artifacts_file: { filename: 'dist.zip', size: 10 } },
  ].map(normalizeJob)
  const evaluation = evaluatePipeline(jobs, config)
  assert.equal(evaluation.testFailedJobs.length, 0)
  assert.equal(evaluation.testOk, true)
  assert.equal(evaluation.buildOk, true)
  assert.equal(evaluation.hasArtifacts, true)
  assert.equal(evaluation.stages.find(stage => stage.name === 'functional').status, 'success')
})

test('host: continue without a new commit resumes a retried green pipeline', { timeout: 90000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'test-fail', tickOnRead: true })
  const repo = createChangedRepo()
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo)
    await engine.startFlow()
    const parked = await waitForWorkflow(engine)
    assert.equal(parked.workflow.state, 'awaiting-fix')
    const pipelineId = parked.pipeline?.id ?? parked.workflow.pipelineId
    assert.ok(pipelineId)
    // The user retries the failed pipeline in GitLab instead of changing code.
    mock.setScenario('success')
    mock.state.retryPipeline(pipelineId)
    await engine.continueFlow()
    const done = await waitForWorkflow(engine, 60000)
    if (done.workflow.state !== 'succeeded') {
      assert.fail(`resume workflow ${done.workflow.state}: ${done.workflow.events.map(event => event.text).join(' | ')}`)
    }
    assert.equal(mock.state.mergeRequests[0].state, 'merged')
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: manual merge is refused until tests and build pass', { timeout: 90000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'test-fail', tickOnRead: true })
  const repo = createChangedRepo()
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo)
    await engine.startFlow()
    const parked = await waitForWorkflow(engine)
    assert.equal(parked.workflow.state, 'awaiting-fix')
    await assert.rejects(
      engine.mergeMergeRequest(parked.mr.iid, parked.mr.sha, { requireBuild: true }),
      /构建|测试/,
    )
    assert.equal(mock.state.mergeRequests[0].state, 'opened')
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: origin mismatch is rejected before pushing', { timeout: 60000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success' })
  const repo = createRepo()
  const { engine } = await createEngine()
  try {
    await login(engine, mock, repo)
    const base = new URL(mock.url)
    assert.throws(
      () => engine.checkOrigin(`https://${base.host}/other/project.git`),
      /不一致/,
    )
    engine.checkOrigin(`https://${base.host}/group/demo.git`)
    engine.checkOrigin(repo.remoteDir)
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: read diagnostics are deduplicated and cleared by a successful refresh', { timeout: 30000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success' })
  const repo = createRepo()
  const { engine } = await createEngine()
  try {
    await engine.login({
      repoUrl: `${mock.url}/group/demo.git`,
      username: 'dev',
      token: 'mock-pat',
      repoPath: repo.dir,
      smokeCommand: 'node smoke.js',
    })
    const original = engine.client.getProject.bind(engine.client)
    engine.client.getProject = async () => { throw new Error('socket hang up') }
    const failed = await engine.snapshot(true)
    assert.equal(failed.diagnostics.length, 1)
    assert.match(failed.diagnostics[0].message, /socket hang up/)
    const failedAgain = await engine.snapshot(true)
    assert.equal(failedAgain.diagnostics.length, 1)
    engine.client.getProject = original
    const recovered = await engine.snapshot(true)
    assert.equal(recovered.diagnostics.length, 0)
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('workspace: remote detection, branch inventory and manual switching', { timeout: 30000 }, async () => {
  assert.deepEqual(remoteToRepoLocation('https://gitlab.example.com/group/sub/proj.git'), {
    repoUrl: 'https://gitlab.example.com/group/sub/proj',
    projectPath: 'group/sub/proj',
  })
  assert.deepEqual(remoteToRepoLocation('git@gitlab.example.com:group/proj.git'), {
    repoUrl: 'https://gitlab.example.com/group/proj',
    projectPath: 'group/proj',
  })
  assert.deepEqual(remoteToRepoLocation('http://git.example.com/team/team/agent.git'), {
    repoUrl: 'http://git.example.com/team/team/agent',
    projectPath: 'team/team/agent',
  })
  assert.equal(remoteToRepoLocation('C:\\work\\local-repo'), null)

  const repo = createRepo()
  const { engine } = await createEngine()
  try {
    fs.writeFileSync(path.join(repo.dir, '.gitlab-ci.yml'), 'stages: [test]\n')
    repo.run(['checkout', '-b', 'feature/demo'])
    const workspace = await engine.saveWorkspace(repo.dir)
    assert.equal(workspace.isGitRepo, true)
    assert.equal(workspace.currentBranch, 'feature/demo')
    assert.equal(workspace.hasGitlabConfig, true)
    assert.ok(workspace.branches.local.includes('main'))
    assert.ok(workspace.branches.local.includes('feature/demo'))
    assert.equal(workspace.repoUrl, null, 'a local bare remote is not a GitLab URL')

    const switched = await engine.switchWorkspaceBranch('main')
    assert.equal(switched.branch, 'main')
    assert.equal(switched.workspace.currentBranch, 'main')
    const snapshot = await engine.snapshot(true)
    assert.equal(snapshot.workspace.currentBranch, 'main')
    assert.equal(engine.getConfig().sourceBranch, '')
  } finally {
    engine.dispose()
    repo.cleanup()
  }
})

test('host: route actions expose workspace detection and branch switching without login', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'glf-workspace-route-'))
  const routes = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'dshHomePath') return (...segments) => path.join(home, ...segments)
      if (name === 'credentials') {
        return { async readRecord() { return null }, async modifyRecord() {}, async deleteRecord() {} }
      }
      return undefined
    },
    effect(fn) { return fn() },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } },
    tools: { register() { return () => {} } },
  }
  await apply(ctx, {})
  const actionRoute = routes.get('/api/gitlab-flow/action')
  const repo = createRepo()
  try {
    repo.run(['checkout', '-b', 'feature/route'])
    const act = async (name, payload = {}) => {
      const response = await actionRoute.fetch(new Request('http://localhost/api/gitlab-flow/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: name, payload }),
      }))
      const body = await response.json()
      assert.equal(body.ok, true, body.error?.message)
      return body.value
    }
    const picked = await act('pick_workspace', { path: repo.dir })
    assert.equal(picked.workspace.currentBranch, 'feature/route')
    assert.ok(picked.snapshot.config.repoPath)
    const switched = await act('switch_branch', { branch: 'main' })
    assert.equal(switched.branch, 'main')
    assert.equal(switched.workspace.currentBranch, 'main')
  } finally {
    repo.cleanup()
  }
})

test('host: PAT login, blank-secret relogin, test_connection and settings save', { timeout: 60000 }, async () => {
  const mock = await startMockGitLab({ scenario: 'success' })
  const repo = createRepo()
  const { engine } = await createEngine()
  try {
    fs.writeFileSync(path.join(repo.dir, 'smoke.js'), 'console.log("pat smoke")\n')
    const test = await engine.testConnection({
      repoUrl: `${mock.url}/group/demo.git`,
      username: 'dev',
      token: 'mock-pat',
    })
    assert.equal(test.project.pathWithNamespace, 'group/demo')
    const loggedIn = await engine.login({
      repoUrl: `${mock.url}/group/demo.git`,
      username: 'dev',
      token: 'mock-pat',
      repoPath: repo.dir,
      smokeCommand: 'node smoke.js',
    })
    assert.equal(loggedIn.connection.authMode, 'token')
    const relogin = await engine.login({
      repoUrl: `${mock.url}/group/demo.git`,
      username: 'dev',
      repoPath: repo.dir,
      smokeCommand: 'node smoke.js',
    })
    assert.equal(relogin.connection.authMode, 'token')
    const revealed = await engine.revealCredentials()
    assert.equal(revealed.token, 'mock-pat')
    assert.equal(revealed.password, '')
    const safeSnapshot = JSON.stringify(await engine.snapshot(true))
    assert.equal(safeSnapshot.includes('mock-pat'), false)
    const settings = await engine.saveSettings({ smokeTimeoutMs: 12000 })
    assert.equal(settings.config.smokeTimeoutMs, 12000)
    await assert.rejects(
      engine.testConnection({ repoUrl: `${mock.url}/group/demo.git`, username: 'dev', password: 'wrong' }),
      /密码|登录/,
    )
  } finally {
    engine.dispose()
    repo.cleanup()
    await mock.close()
  }
})

test('host: registered Fetch routes serve state, action, job log and artifact', { timeout: 90000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'glf-routes-test-'))
  const routes = new Map()
  let record = null
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'dshHomePath') return (...segments) => path.join(home, ...segments)
      if (name === 'credentials') {
        return {
          async readRecord() { return record },
          async modifyRecord(_key, mutate) {
            const next = await mutate(record)
            assertJsonLossless(next.payload)
            record = next
          },
          async deleteRecord() { record = null },
        }
      }
      return undefined
    },
    effect(fn) { return fn() },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } },
    tools: { register() { return () => {} } },
  }
  await apply(ctx, {})
  assert.deepEqual([...routes.keys()].sort(), [
    '/api/gitlab-flow/action',
    '/api/gitlab-flow/artifact',
    '/api/gitlab-flow/log',
    '/api/gitlab-flow/state',
  ])

  const mock = await startMockGitLab({ scenario: 'success', tickOnRead: true })
  const repo = createChangedRepo({ readme: '# route change\n' })
  try {
    const actionRoute = routes.get('/api/gitlab-flow/action')
    const stateRoute = routes.get('/api/gitlab-flow/state')
    const logRoute = routes.get('/api/gitlab-flow/log')
    const artifactRoute = routes.get('/api/gitlab-flow/artifact')
    const action = async (name, payload = {}) => {
      const response = await actionRoute.fetch(new Request('http://localhost/api/gitlab-flow/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: name, payload }),
      }))
      const body = await response.json()
      assert.equal(body.ok, true, body.error?.message)
      return body.value
    }
    const loginResult = await action('login', {
      repoUrl: `${mock.url}/group/demo.git`,
      username: 'dev',
      password: 'secret',
      repoPath: repo.dir,
      smokeCommand: 'node smoke.js',
      targetBranch: 'main',
      functionalStages: ['functional'],
      fullStages: ['full'],
      buildStage: 'build',
      pollIntervalMs: 50,
      ciTimeoutMs: 20000,
    })
    assert.equal(loginResult.snapshot.connection.username, 'dev')
    const revealed = await action('reveal_credentials')
    assert.equal(revealed.credentials.password, 'secret')
    await action('start_flow')
    const snapshot = await waitFor(async () => {
      const response = await stateRoute.fetch(new Request('http://localhost/api/gitlab-flow/state?refresh=1'))
      const body = await response.json()
      assert.equal(body.ok, true, body.error?.message)
      return TERMINAL.has(body.value.workflow.state) ? body.value : undefined
    }, { timeoutMs: 60000, intervalMs: 120 })
    assert.equal(snapshot.workflow.state, 'succeeded')
    const buildJob = snapshot.pipeline.stages.flatMap(stage => stage.jobs).find(job => job.name === 'build')
    assert.ok(buildJob)

    const logResponse = await logRoute.fetch(new Request(`http://localhost/api/gitlab-flow/log?kind=job&jobId=${buildJob.id}`))
    const logBody = await logResponse.json()
    assert.equal(logBody.ok, true)
    assert.ok(logBody.value.text.length > 0)

    const smokeLog = await logRoute.fetch(new Request('http://localhost/api/gitlab-flow/log?kind=smoke'))
    const smokeBody = await smokeLog.json()
    assert.match(smokeBody.value.text, /smoke ok/)

    const artifactResponse = await artifactRoute.fetch(new Request(`http://localhost/api/gitlab-flow/artifact?jobId=${buildJob.id}`))
    assert.equal(artifactResponse.status, 200)
    assert.match(artifactResponse.headers.get('content-disposition') ?? '', /attachment/)
    assert.ok(Buffer.from(await artifactResponse.arrayBuffer()).length > 0)

    const jobAction = await action('job_action', { jobId: buildJob.id, operation: 'retry' })
    assert.match(jobAction.message, /重新运行/)
    const logout = await action('logout')
    assert.equal(logout.snapshot.connection, null)
  } finally {
    repo.cleanup()
    await mock.close()
  }
})
