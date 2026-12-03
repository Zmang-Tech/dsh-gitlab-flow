/**
 * Full-process GitLab workflow engine.
 *
 * Steps: local change check -> local sandbox smoke test -> commit -> push ->
 * merge request -> CI functional/full tests -> build artifacts -> auto merge.
 * The engine never edits code; when a test or the smoke command fails it parks
 * the run in `awaiting-fix`, the agent/user fixes the code, and `continueFlow`
 * repeats the local steps and pushes a new commit.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  configFromLoginPayload,
  normalizeConfig,
  parseRepoLocation,
  publicConfig,
  validateFlowConfig,
} from './config.js'
import { GitLabClient, signInWithPassword } from './gitlab-client.js'
import {
  commitAll,
  getStatus,
  listBranches,
  prepareBranch,
  pushBranch,
  resolveRepo,
  switchBranch,
} from './git-ops.js'
import {
  errorText,
  FlowError,
  flowError,
  isRecord,
  makeRunId,
  nowMs,
  sleep,
  stripAnsi,
  tailText,
  text,
} from './util.js'

/** Fixed workflow stages rendered by the board. */
const STAGE_DEFS = Object.freeze([
  { id: 'local', label: '本地改动' },
  { id: 'smoke', label: '本地沙箱烟测' },
  { id: 'commit', label: '提交代码' },
  { id: 'push', label: '推送分支' },
  { id: 'mr', label: '创建合并请求' },
  { id: 'ci-test', label: 'CI 功能/全量测试' },
  { id: 'build', label: '构建出包' },
  { id: 'merge', label: '自动合并' },
  { id: 'done', label: '完成' },
])

const ACTIVE_JOB_STATUSES = new Set(['created', 'pending', 'running', 'preparing', 'waiting_for_resource', 'scheduled'])

/** Strip inline credentials from a remote URL before showing it to the browser. */
function sanitizeRemoteUrl(value) {
  const raw = text(value)
  if (!raw) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      url.username = ''
      url.password = ''
      return url.toString().replace(/\/+$/, '')
    } catch {
      return ''
    }
  }
  return raw
}

/**
 * Convert a git origin into the GitLab web repository URL the login card asks
 * for. HTTPS/HTTP remotes keep their scheme; SSH/scp remotes become HTTPS.
 * @param {string} remoteUrl
 * @returns {{ repoUrl: string, projectPath: string } | null}
 */
export function remoteToRepoLocation(remoteUrl) {
  const raw = sanitizeRemoteUrl(remoteUrl)
  if (!raw) return null
  // Local path remotes (test mirrors, file://) have no GitLab web URL.
  if (/^(file:|[A-Za-z]:[\\/]|\\\\|\/|\.{1,2}[\\/])/.test(raw)) return null
  let protocol = ''
  let hostname = ''
  let port = ''
  let pathname = ''
  if (/^(https?|ssh|git):\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      protocol = url.protocol.toLowerCase()
      hostname = url.hostname
      port = url.port
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(raw)
    if (!scp) return null
    hostname = scp[1]
    pathname = scp[2]
  }
  pathname = pathname
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
  if (!hostname || !pathname) return null
  const scheme = protocol === 'http:' ? 'http' : 'https'
  const suffix = port && port !== '443' && port !== '80' ? `:${port}` : ''
  return {
    repoUrl: `${scheme}://${hostname}${suffix}/${pathname}`,
    projectPath: pathname,
  }
}

/** Normalize one GitLab job into the board contract. */
export function normalizeJob(raw) {
  const source = isRecord(raw) ? raw : {}
  const artifacts = Array.isArray(source.artifacts)
    ? source.artifacts.map(item => ({
        filename: text(item?.filename),
        size: Number.isFinite(item?.size) ? item.size : 0,
        fileType: text(item?.file_type),
        fileFormat: text(item?.file_format),
        expireAt: text(item?.expire_at) || null,
      }))
    : []
  const artifactsFile = isRecord(source.artifacts_file)
    ? {
        filename: text(source.artifacts_file.filename, 'artifacts.zip') || 'artifacts.zip',
        size: Number.isFinite(source.artifacts_file.size) ? source.artifacts_file.size : 0,
      }
    : null
  return {
    id: Number.isFinite(source.id) ? source.id : Number(source.id) || 0,
    name: text(source.name, 'job') || 'job',
    stage: text(source.stage, 'default') || 'default',
    status: text(source.status, 'pending') || 'pending',
    when: text(source.when),
    manual: source.when === 'manual' || source.manual === true,
    allowFailure: source.allow_failure === true,
    duration: Number.isFinite(source.duration) ? source.duration : null,
    queuedDuration: Number.isFinite(source.queued_duration) ? source.queued_duration : null,
    webUrl: text(source.web_url),
    startedAt: text(source.started_at) || null,
    finishedAt: text(source.finished_at) || null,
    artifacts,
    artifactsFile,
    hasTrace: ['running', 'success', 'failed', 'canceled'].includes(text(source.status)),
  }
}

/** Normalize one pipeline into the board contract subset. */
export function normalizePipeline(raw) {
  const source = isRecord(raw) ? raw : {}
  return {
    id: Number.isFinite(source.id) ? source.id : Number(source.id) || 0,
    iid: Number.isFinite(source.iid) ? source.iid : Number(source.iid) || 0,
    status: text(source.status, 'unknown') || 'unknown',
    source: text(source.source),
    ref: text(source.ref),
    sha: text(source.sha),
    webUrl: text(source.web_url),
    createdAt: text(source.created_at),
    updatedAt: text(source.updated_at),
  }
}

/** Normalize one merge request. */
export function normalizeMr(raw) {
  if (!isRecord(raw)) return null
  const pipelineRaw = isRecord(raw.head_pipeline) ? raw.head_pipeline : isRecord(raw.pipeline) ? raw.pipeline : null
  return {
    iid: Number.isFinite(raw.iid) ? raw.iid : Number(raw.iid) || 0,
    title: text(raw.title),
    state: text(raw.state, 'opened') || 'opened',
    detailedMergeStatus: text(raw.detailed_merge_status, text(raw.merge_status)) || 'unknown',
    mergeStatus: text(raw.merge_status),
    hasConflicts: raw.has_conflicts === true,
    webUrl: text(raw.web_url),
    sourceBranch: text(raw.source_branch),
    targetBranch: text(raw.target_branch),
    sha: text(raw.sha),
    author: text(raw.author?.name, text(raw.author?.username)) || '',
    createdAt: text(raw.created_at),
    updatedAt: text(raw.updated_at),
    pipeline: pipelineRaw ? normalizePipeline(pipelineRaw) : null,
  }
}

/** Group jobs by stage, preserving GitLab's stage order. */
export function groupJobs(jobs) {
  const stages = new Map()
  for (const job of jobs) {
    if (!stages.has(job.stage)) stages.set(job.stage, [])
    stages.get(job.stage).push(job)
  }
  return [...stages.entries()].map(([name, list]) => {
    const statuses = list.map(job => job.status)
    const blockingFailed = list.some(job => job.status === 'failed' && job.allowFailure !== true)
    const status = blockingFailed
      ? 'failed'
      : statuses.includes('running')
        ? 'running'
        : statuses.includes('pending') || statuses.includes('created')
          ? 'pending'
          : statuses.includes('manual')
            ? 'manual'
            : statuses.includes('canceled')
              ? 'canceled'
              : statuses.every(item => item === 'skipped')
                ? 'skipped'
                : 'success'
    return { name, status, jobs: list }
  })
}

/** Whether one job counts as successfully finished for gating. */
function jobSucceeded(job) {
  return job.status === 'success'
    || job.status === 'skipped'
    || (job.status === 'failed' && job.allowFailure)
    || (job.status === 'manual' && job.allowFailure)
}

/** Whether one job blocks the gate. Jobs marked `allow_failure` never block. */
function jobFailed(job) {
  return (job.status === 'failed' || job.status === 'canceled') && !job.allowFailure
}

/** Match an actual stage name against configured candidates. */
function matchStage(stageNames, candidates, fallbackPattern, excluded) {
  const lower = stageNames.map(name => ({ name, lower: name.toLowerCase() }))
  for (const candidate of candidates) {
    const wanted = candidate.toLowerCase()
    const exact = lower.find(item => item.lower === wanted && !excluded.has(item.name))
    if (exact) return exact.name
  }
  for (const candidate of candidates) {
    const wanted = candidate.toLowerCase()
    const partial = lower.find(item => (item.lower.includes(wanted) || wanted.includes(item.lower)) && !excluded.has(item.name))
    if (partial) return partial.name
  }
  if (fallbackPattern) {
    const found = lower.find(item => fallbackPattern.test(item.lower) && !excluded.has(item.name))
    if (found) return found.name
  }
  return null
}

/**
 * Evaluate a pipeline's jobs against the configured test/build stages.
 * @param {Array<ReturnType<typeof normalizeJob>>} jobs
 * @param {typeof DEFAULT_CONFIG} config
 */
export function evaluatePipeline(jobs, config) {
  const stages = groupJobs(jobs)
  const stageNames = stages.map(stage => stage.name)
  const excluded = new Set()
  const functionalStage = matchStage(stageNames, config.functionalStages, /test|unit|spec/, excluded)
  if (functionalStage) excluded.add(functionalStage)
  const fullStage = matchStage(stageNames, config.fullStages, /full|integration|e2e|regression|acceptance/, excluded)
  if (fullStage) excluded.add(fullStage)
  const buildStage = matchStage(stageNames, [config.buildStage], /build|package|release|artifact|dist/, excluded) ?? stageNames.find(name => name.toLowerCase() === config.buildStage.toLowerCase()) ?? null
  const selectStage = name => (name ? stages.find(stage => stage.name === name)?.jobs ?? [] : [])
  const functionalJobs = selectStage(functionalStage)
  const fullJobs = selectStage(fullStage)
  const buildJobs = selectStage(buildStage)
  const testJobs = [...functionalJobs, ...fullJobs]
  const testFound = testJobs.length > 0
  const testFailedJobs = testJobs.filter(jobFailed)
  const testPendingJobs = testJobs.filter(job => ACTIVE_JOB_STATUSES.has(job.status) || job.status === 'manual')
  const testOk = testFound && testJobs.every(jobSucceeded)
  const testManualJobs = testJobs.filter(job => job.status === 'manual')
  const buildFailedJobs = buildJobs.filter(jobFailed)
  const buildPendingJobs = buildJobs.filter(job => ACTIVE_JOB_STATUSES.has(job.status) || job.status === 'manual')
  const buildManualJobs = buildJobs.filter(job => job.status === 'manual')
  const buildOk = buildJobs.length > 0 && buildJobs.every(jobSucceeded)
  const artifactJob = buildJobs.find(job => job.status === 'success' && (job.artifacts.length > 0 || job.artifactsFile))
    ?? buildJobs.find(job => job.artifacts.length > 0 || job.artifactsFile)
    ?? null
  return {
    stages,
    stageNames,
    functionalStage,
    fullStage,
    buildStage,
    functionalJobs,
    fullJobs,
    testJobs,
    testFound,
    testOk,
    testFailedJobs,
    testPendingCount: testPendingJobs.length,
    testManualJobs,
    buildJobs,
    buildOk,
    buildFailedJobs,
    buildPendingCount: buildPendingJobs.length,
    buildManualJobs,
    artifactJob,
    hasArtifacts: Boolean(artifactJob),
  }
}

/** Normalize a stage id list without duplicates. */
function stageIndex(stages, id) {
  return stages.findIndex(stage => stage.id === id)
}

/** Build the initial workflow view. */
function initialStages() {
  return STAGE_DEFS.map(stage => ({ ...stage, status: 'pending', detail: '' }))
}

/** Build an empty workflow state. */
function initialWorkflow() {
  return {
    state: 'idle',
    stage: 'idle',
    stages: initialStages(),
    message: '',
    startedAt: null,
    updatedAt: null,
    runId: null,
    awaitingFix: null,
    branch: null,
    commitSha: null,
    mrIid: null,
    pipelineId: null,
    events: [],
  }
}

/** Normalize a stored workflow back into the current shape. */
function hydrateWorkflow(stored) {
  if (!isRecord(stored)) return initialWorkflow()
  const stages = initialStages()
  if (Array.isArray(stored.stages)) {
    for (const saved of stored.stages) {
      const index = stageIndex(stages, saved?.id)
      if (index >= 0 && typeof saved.status === 'string') {
        stages[index].status = saved.status
        stages[index].detail = typeof saved.detail === 'string' ? saved.detail : ''
      }
    }
  }
  return {
    ...initialWorkflow(),
    ...stored,
    stages: Array.isArray(stored.stages) ? stages : initialStages(),
    events: Array.isArray(stored.events) ? stored.events.slice(-200) : [],
  }
}

/** Factory for a GitLab client from a credential payload. */
function clientFromCredentials(credentials, config) {
  if (!credentials || !credentials.baseUrl) return null
  const hasToken = Boolean(text(credentials.token))
  const hasCookie = Boolean(text(credentials.cookie))
  if (!hasToken && !hasCookie) return null
  return new GitLabClient({
    baseUrl: credentials.baseUrl,
    insecureTls: config.insecureTls === true,
    auth: hasToken
      ? { mode: 'token', token: text(credentials.token) }
      : { mode: 'session', cookie: text(credentials.cookie) },
  })
}

/**
 * The workflow engine. Owned by the Host plugin; all HTTP actions and the agent
 * tool delegate here.
 */
export class WorkflowEngine {
  /**
   * @param {{
   *   logger?: { info: Function, warn: Function, error?: Function },
   *   store: import('./state-store.js').StateStore,
   *   credentials: { read: () => Promise<object|null>, write: (payload: object) => Promise<void>, clear: () => Promise<void> },
   *   smoke: import('./smoke.js').SmokeRunner,
   *   onChanged?: () => void,
   * }} options
   */
  constructor(options) {
    this.logger = options.logger
    this.store = options.store
    this.credentialsAdapter = options.credentials
    this.smoke = options.smoke
    this.onChanged = options.onChanged
    this.workflow = hydrateWorkflow(options.store.get()?.workflow)
    this.selectedPipelineId = options.store.get()?.selectedPipelineId ?? null
    this.credentials = null
    this.client = null
    this.project = null
    this.user = null
    this.cache = { at: 0, data: null }
    this.diagnostics = []
    this.runningPromise = null
    this.abortController = null
    this.lastEvaluation = null
    this.lastGitStatus = null
    this.workspaceCache = { at: 0, path: '', value: null }
    this.disposed = false
  }

  /** Load credentials once (and refresh after login/logout). */
  async loadCredentials(force = false) {
    if (this.credentials && !force) return this.credentials
    try {
      const payload = await this.credentialsAdapter.read()
      this.credentials = isRecord(payload) ? payload : null
      this.client = clientFromCredentials(this.credentials, this.getConfig())
      this.user = this.credentials?.user && isRecord(this.credentials.user) ? this.credentials.user : null
    } catch (error) {
      this.diagnostics.push({ level: 'error', message: `读取 GitLab 凭据失败：${errorText(error)}`, at: nowMs() })
      this.credentials = null
      this.client = null
    }
    return this.credentials
  }

  /** Effective configuration. */
  getConfig() {
    return normalizeConfig({ ...DEFAULT_CONFIG, ...(this.store.get()?.config ?? {}) })
  }

  /** Push a diagnostic, keeping the newest entries. */
  diag(level, message) {
    const text = String(message)
    const last = this.diagnostics[this.diagnostics.length - 1]
    if (last && last.level === level && last.message === text) {
      last.at = nowMs()
      return
    }
    this.diagnostics.push({ level, message: text, at: nowMs() })
    if (this.diagnostics.length > 20) this.diagnostics = this.diagnostics.slice(-20)
  }

  /** Public workflow view. */
  publicWorkflow() {
    return {
      ...this.workflow,
      stages: this.workflow.stages.map(stage => ({ ...stage })),
      events: this.workflow.events.slice(-100),
      awaitingFix: this.workflow.awaitingFix ? { ...this.workflow.awaitingFix } : null,
    }
  }

  /** Persist the durable subset. */
  async persist() {
    try {
      await this.store.patch({
        workflow: this.publicWorkflow(),
        selectedPipelineId: this.selectedPipelineId,
      })
      this.onChanged?.()
    } catch (error) {
      this.logger?.warn?.(`[gitlab-flow] persist failed: ${errorText(error)}`)
    }
  }

  /** Append one workflow event. */
  event(level, message) {
    this.workflow.events.push({ at: nowMs(), level, text: String(message).slice(0, 2000) })
    if (this.workflow.events.length > 200) this.workflow.events = this.workflow.events.slice(-200)
    this.workflow.updatedAt = nowMs()
  }

  /** Mark a stage running and everything before it passed. */
  setStage(id, detail = '') {
    const index = stageIndex(this.workflow.stages, id)
    if (index < 0) return
    this.workflow.stages = this.workflow.stages.map((stage, position) => {
      if (position < index) return { ...stage, status: 'passed', detail: stage.detail || '' }
      if (position === index) return { ...stage, status: 'running', detail }
      return { ...stage, status: 'pending', detail: '' }
    })
    this.workflow.stage = id
    this.workflow.state = 'running'
    this.workflow.updatedAt = nowMs()
    this.event('info', `${STAGE_DEFS[index].label}：${detail || '进行中'}`)
    void this.persist()
  }

  /** Mark the current stage passed. */
  passStage(id = this.workflow.stage, detail = '') {
    const index = stageIndex(this.workflow.stages, id)
    if (index < 0) return
    this.workflow.stages = this.workflow.stages.map((stage, position) => {
      if (position === index) return { ...stage, status: 'passed', detail: detail || stage.detail }
      return stage
    })
    this.workflow.updatedAt = nowMs()
  }

  /** Park the run in awaiting-fix or failed. */
  async failStage(id, code, reason, fixable = true) {
    const index = stageIndex(this.workflow.stages, id)
    if (index >= 0) {
      this.workflow.stages = this.workflow.stages.map((stage, position) => {
        if (position === index) return { ...stage, status: 'failed', detail: reason }
        return stage
      })
    }
    this.workflow.stage = id
    this.workflow.awaitingFix = fixable ? { stage: id, code, reason } : null
    this.workflow.state = fixable ? 'awaiting-fix' : 'failed'
    this.workflow.message = reason
    this.workflow.updatedAt = nowMs()
    this.event(fixable ? 'warn' : 'error', `${STAGE_DEFS[Math.max(0, index)]?.label ?? id}：${reason}`)
    await this.persist()
  }

  /** Finish the run successfully. */
  async succeed() {
    this.workflow.stages = this.workflow.stages.map(stage => ({ ...stage, status: 'passed' }))
    this.workflow.state = 'succeeded'
    this.workflow.stage = 'done'
    this.workflow.awaitingFix = null
    this.workflow.message = '全流程完成，构建产物已就绪。'
    this.workflow.updatedAt = nowMs()
    this.event('success', this.workflow.message)
    await this.persist()
  }

  /** An unexpected engine failure. */
  async fail(reason) {
    this.workflow.state = 'failed'
    this.workflow.message = reason
    this.workflow.awaitingFix = null
    this.workflow.updatedAt = nowMs()
    this.event('error', reason)
    await this.persist()
  }

  /** The current workflow snapshot with connection, pipeline, MR and artifacts. */
  async snapshot(force = false) {
    const data = await this.refresh(force)
    return {
      ...data,
      workflow: this.publicWorkflow(),
      smoke: this.smoke.snapshot(),
      diagnostics: this.diagnostics.slice(-10),
    }
  }

  /** Refresh GitLab-derived board data. Read failures are diagnostics, not crashes. */
  async refresh(force = false) {
    const config = this.getConfig()
    const credentials = await this.loadCredentials()
    const base = {
      version: 1,
      connection: null,
      project: null,
      config: publicConfig(config),
      pipeline: null,
      mr: null,
      artifacts: [],
      recentPipelines: [],
      workspace: null,
      capabilities: { connected: false, canManageJobs: false, canMerge: false, canStartFlow: false },
    }
    base.workspace = await this.getWorkspaceInfo()
    if (!credentials?.baseUrl) return base
    const connection = {
      baseUrl: text(credentials.baseUrl),
      username: text(credentials.username),
      authMode: text(credentials.token) ? 'token' : 'password',
      projectPath: text(credentials.projectPath),
      projectId: Number.isFinite(credentials.projectId) ? credentials.projectId : null,
      projectName: text(credentials.projectName),
      webUrl: text(credentials.webUrl) || `${text(credentials.baseUrl)}/${text(credentials.projectPath)}`,
      defaultBranch: text(credentials.defaultBranch) || config.targetBranch,
      avatarUrl: text(credentials.avatarUrl) || null,
    }
    base.connection = connection
    base.capabilities.connected = true
    base.capabilities.canManageJobs = true
    base.capabilities.canMerge = true
    base.capabilities.canStartFlow = Boolean(config.repoPath && config.smokeCommand)
    if (!this.client) this.client = clientFromCredentials(credentials, config)
    if (!this.client) return base
    if (!force && this.cache.data && nowMs() - this.cache.at < 1500) {
      return { ...this.cache.data, config: publicConfig(config), workflow: this.publicWorkflow() }
    }
    // Every real read replaces the previous attempt's read diagnostics; a
    // recovered connection should not keep showing old socket errors.
    this.diagnostics = []
    const projectId = connection.projectId
    try {
      const project = await this.client.getProject(credentials.projectPath)
      this.project = isRecord(project) ? project : null
      if (this.project) {
        connection.projectId = Number(this.project.id) || connection.projectId
        connection.projectName = text(this.project.name) || connection.projectName
        connection.webUrl = text(this.project.web_url) || connection.webUrl
        connection.defaultBranch = text(this.project.default_branch) || connection.defaultBranch
        connection.avatarUrl = text(this.project.avatar_url) || connection.avatarUrl
        base.project = {
          id: connection.projectId,
          pathWithNamespace: text(this.project.path_with_namespace) || credentials.projectPath,
          name: connection.projectName,
          webUrl: connection.webUrl,
          defaultBranch: connection.defaultBranch,
        }
      }
    } catch (error) {
      this.diag('error', `读取项目失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const projectIdFinal = connection.projectId
    if (!projectIdFinal) return { ...base, diagnostics: this.diagnostics.slice(-10) }
    base.connection = connection

    // Merge request for the flow branch (or the configured source branch). CI
    // is only visible through a merge request: without one the board shows an
    // empty state instead of unrelated project pipelines (requirement 5).
    let mr = null
    try {
      mr = await this.findMergeRequest(connection, config)
    } catch (error) {
      this.diag('warn', `读取合并请求失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!mr) {
      const empty = { ...base, diagnostics: this.diagnostics.slice(-10) }
      this.cache = { at: nowMs(), data: empty }
      return empty
    }
    base.mr = normalizeMr(mr)
    this.workflow.mrIid = base.mr.iid

    // Pipelines attached to this merge request, newest first.
    let mrPipelines = []
    if (mr.iid) {
      try {
        const list = await this.client.getMergeRequestPipelines(projectIdFinal, mr.iid)
        mrPipelines = Array.isArray(list)
          ? list.map(normalizePipeline).filter(item => item.id > 0)
          : []
      } catch {
        // older GitLab versions may not expose this endpoint; fall back to the
        // head_pipeline object carried by the merge request.
      }
    }
    const headPipelineRaw = isRecord(mr.head_pipeline) ? mr.head_pipeline : isRecord(mr.pipeline) ? mr.pipeline : null
    const headPipelineId = headPipelineRaw ? Number(headPipelineRaw.id) : null
    if (headPipelineId && !mrPipelines.some(item => item.id === headPipelineId)) {
      mrPipelines.push(normalizePipeline(headPipelineRaw))
    }
    mrPipelines.sort((a, b) => b.id - a.id)
    base.recentPipelines = mrPipelines

    // Board pipeline: an explicit MR-pipeline selection or the MR's newest one.
    let pipeline = null
    let jobs = []
    const pipelineCandidates = []
    if (this.selectedPipelineId && mrPipelines.some(item => item.id === this.selectedPipelineId)) {
      pipelineCandidates.push(this.selectedPipelineId)
    }
    if (headPipelineId) pipelineCandidates.push(headPipelineId)
    if (mrPipelines.length > 0) pipelineCandidates.push(mrPipelines[0].id)
    const pipelineId = pipelineCandidates.find(id => Number.isFinite(id) && id > 0) ?? null
    if (pipelineId) {
      try {
        const rawPipeline = await this.client.getPipeline(projectIdFinal, pipelineId)
        pipeline = normalizePipeline(rawPipeline)
        jobs = (await this.client.getPipelineJobs(projectIdFinal, pipelineId)).map(normalizeJob)
        this.lastEvaluation = evaluatePipeline(jobs, config)
      } catch (error) {
        this.diag('warn', `读取流水线 #${pipelineId} 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (pipeline) {
      const evaluation = this.lastEvaluation ?? evaluatePipeline(jobs, config)
      const stats = { total: jobs.length, success: 0, failed: 0, running: 0, pending: 0, manual: 0, skipped: 0, canceled: 0 }
      for (const job of jobs) {
        if (job.status === 'success') stats.success += 1
        else if (job.status === 'failed') stats.failed += 1
        else if (job.status === 'running') stats.running += 1
        else if (job.status === 'manual') stats.manual += 1
        else if (job.status === 'skipped') stats.skipped += 1
        else if (job.status === 'canceled') stats.canceled += 1
        else stats.pending += 1
      }
      base.pipeline = {
        ...pipeline,
        stages: evaluation.stages,
        stats,
      }
      // Artifact entries: the job archive downloads with an empty path; the
      // other artifact types (junit, coverage, metadata, ...) are files inside
      // that archive and download by their reported file name.
      const artifactEntries = new Map()
      for (const job of jobs) {
        const baseEntry = {
          jobId: job.id,
          jobName: job.name,
          stage: job.stage,
          status: job.status,
          webUrl: job.webUrl,
        }
        if (job.artifactsFile) {
          artifactEntries.set(`archive|${job.artifactsFile.filename}`, {
            ...baseEntry,
            filename: job.artifactsFile.filename,
            size: job.artifactsFile.size,
            fileType: 'archive',
            expireAt: null,
            path: '',
          })
        }
        for (const artifact of job.artifacts) {
          const fileType = artifact.fileType || 'file'
          const path = fileType === 'archive' ? '' : artifact.filename
          // The archive row is already present from artifacts_file; use the
          // same key so the two API shapes cannot produce duplicate rows.
          const key = fileType === 'archive' ? `archive|${artifact.filename}` : `${fileType}|${artifact.filename}|${path}`
          artifactEntries.set(key, {
            ...baseEntry,
            filename: artifact.filename || 'artifact',
            size: artifact.size,
            fileType,
            expireAt: artifact.expireAt,
            path,
          })
        }
      }
      base.artifacts = [...artifactEntries.values()]
      base.capabilities.canMerge = Boolean(
        base.mr
        && base.mr.state === 'opened'
        && base.mr.hasConflicts !== true
        && (!evaluation.testFound || evaluation.testOk)
        && evaluation.buildOk
        && evaluation.hasArtifacts
        && String(base.mr.sha) === String(base.pipeline.sha),
      )
    }
    const data = {
      ...base,
      pipeline: base.pipeline,
      mr: base.mr,
      artifacts: base.artifacts,
      recentPipelines: base.recentPipelines,
      diagnostics: this.diagnostics.slice(-10),
    }
    this.cache = { at: nowMs(), data }
    return data
  }

  /** Find the merge request tracked by the workflow, else the newest open one for the branch. */
  async findMergeRequest(connection, config) {
    if (!this.client) return null
    const projectId = connection.projectId
    if (!projectId) return null
    if (this.workflow.mrIid) {
      try {
        const mr = await this.client.getMergeRequest(projectId, this.workflow.mrIid)
        if (isRecord(mr)) return mr
      } catch {
        // fall through to branch lookup
      }
    }
    let branch = this.workflow.branch || this.selectedBranch || config.sourceBranch
    if (!branch && config.repoPath) {
      try {
        const status = await getStatus(config.repoPath)
        branch = status.branch !== 'HEAD' ? status.branch : ''
        this.selectedBranch = branch
      } catch {
        branch = ''
      }
    }
    if (!branch) return null
    const open = await this.client.listMergeRequests(projectId, { state: 'opened', sourceBranch: branch, perPage: 5 })
    if (Array.isArray(open) && open.length > 0) {
      const newest = [...open].sort((a, b) => (Number(b.iid) || 0) - (Number(a.iid) || 0))[0]
      if (isRecord(newest)) return newest
    }
    const all = await this.client.listMergeRequests(projectId, { state: 'all', sourceBranch: branch, perPage: 5 })
    if (Array.isArray(all) && all.length > 0) {
      const newest = [...all].sort((a, b) => (Number(b.iid) || 0) - (Number(a.iid) || 0))[0]
      if (isRecord(newest)) return newest
    }
    return null
  }

  /** Log in with a repository URL plus username/password or a personal access token. */
  async login(payload) {
    const input = isRecord(payload) ? payload : {}
    const location = parseRepoLocation({
      repoUrl: text(input.repoUrl),
      serviceUrl: text(input.serviceUrl),
      projectPath: text(input.projectPath),
    })
    const username = text(input.username)
    if (!username) throw flowError('missing-username', '请填写 GitLab 用户名')
    const password = text(input.password)
    const token = text(input.token)
    const insecureTls = input.insecureTls === true
    const existing = await this.loadCredentials()
    const reuse = !password && !token
      && existing
      && existing.baseUrl === location.baseUrl
      && text(existing.username) === username
      && (text(existing.token) || text(existing.cookie))
    if (!password && !token && !reuse) {
      throw flowError('missing-password', '请填写 GitLab 密码或个人访问令牌')
    }
    let auth
    let user = null
    if (reuse) {
      auth = text(existing.token)
        ? { mode: 'token', token: text(existing.token) }
        : { mode: 'session', cookie: text(existing.cookie) }
      user = isRecord(existing.user) ? existing.user : null
    } else if (token) {
      const client = new GitLabClient({
        baseUrl: location.baseUrl,
        insecureTls,
        auth: { mode: 'token', token },
      })
      user = await client.getUser()
      auth = { mode: 'token', token }
    } else {
      const signedIn = await signInWithPassword(location.baseUrl, username, password, { insecureTls })
      auth = { mode: 'session', cookie: signedIn.cookie }
      user = signedIn.user
    }
    const client = new GitLabClient({
      baseUrl: location.baseUrl,
      insecureTls,
      auth: auth.mode === 'token' ? { mode: 'token', token: auth.token } : { mode: 'session', cookie: auth.cookie },
    })
    const project = await client.getProject(location.projectPath)
    if (!isRecord(project)) throw flowError('project-not-found', '无法读取 GitLab 项目，请检查项目路径和权限')
    const previousConfig = this.getConfig()
    const config = configFromLoginPayload(input, previousConfig)
    config.insecureTls = insecureTls
    const credentialPayload = {
      baseUrl: location.baseUrl,
      projectPath: location.projectPath,
      username,
      insecureTls,
      projectId: Number(project.id) || null,
      projectName: text(project.name),
      webUrl: text(project.web_url),
      defaultBranch: text(project.default_branch),
      avatarUrl: text(project.avatar_url) || null,
      user: isRecord(user) ? user : null,
      updatedAt: nowMs(),
    }
    // Optional secrets are omitted rather than stored as `undefined`: the
    // credential store only accepts lossless JSON.
    const passwordValue = password || (reuse ? text(existing.password) : '')
    if (passwordValue) credentialPayload.password = passwordValue
    const tokenValue = token || (reuse ? text(existing.token) : '')
    if (tokenValue) credentialPayload.token = tokenValue
    const cookieValue = auth.mode === 'session' ? auth.cookie : (reuse ? text(existing.cookie) : '')
    if (cookieValue) credentialPayload.cookie = cookieValue
    await this.credentialsAdapter.write(credentialPayload)
    this.credentials = credentialPayload
    this.client = client
    this.user = isRecord(user) ? user : null
    this.project = project
    this.cache = { at: 0, data: null }
    this.selectedPipelineId = null
    this.workflow = {
      ...initialWorkflow(),
      state: 'idle',
      message: `已连接 ${text(project.path_with_namespace) || location.projectPath}`,
      updatedAt: nowMs(),
      events: [{ at: nowMs(), level: 'success', text: `已连接 ${text(project.path_with_namespace) || location.projectPath}` }],
    }
    await this.store.patch({ config: { ...config, repoPath: config.repoPath || '' }, selectedPipelineId: null })
    await this.persist()
    return this.snapshot(true)
  }

  /** Test connection details without saving them. */
  async testConnection(payload) {
    const input = isRecord(payload) ? payload : {}
    if (!input.repoUrl && !input.serviceUrl) throw flowError('missing-repo', '请填写 GitLab 仓库地址')
    const location = parseRepoLocation({
      repoUrl: text(input.repoUrl),
      serviceUrl: text(input.serviceUrl),
      projectPath: text(input.projectPath),
    })
    const username = text(input.username)
    const password = text(input.password)
    const token = text(input.token)
    const insecureTls = input.insecureTls === true
    if (!username) throw flowError('missing-username', '请填写 GitLab 用户名')
    let client
    let user = null
    const existing = await this.loadCredentials()
    const reuse = !password && !token
      && existing
      && existing.baseUrl === location.baseUrl
      && text(existing.username) === username
      && (text(existing.token) || text(existing.cookie))
    if (reuse) {
      client = clientFromCredentials(existing, this.getConfig())
      user = isRecord(existing.user) ? existing.user : null
    } else if (token) {
      client = new GitLabClient({ baseUrl: location.baseUrl, insecureTls, auth: { mode: 'token', token } })
      user = await client.getUser()
    } else {
      if (!password) throw flowError('missing-password', '请填写密码或个人访问令牌')
      const signedIn = await signInWithPassword(location.baseUrl, username, password, { insecureTls })
      client = new GitLabClient({
        baseUrl: location.baseUrl,
        insecureTls,
        auth: { mode: 'session', cookie: signedIn.cookie },
      })
      user = signedIn.user ?? await client.getUser()
    }
    const project = await client.getProject(location.projectPath)
    return {
      project: {
        id: Number(project?.id) || null,
        pathWithNamespace: text(project?.path_with_namespace) || location.projectPath,
        name: text(project?.name),
        webUrl: text(project?.web_url),
        defaultBranch: text(project?.default_branch),
      },
      user: isRecord(user) ? { username: text(user.username), name: text(user.name) } : null,
      baseUrl: location.baseUrl,
      projectPath: location.projectPath,
    }
  }

  /** Return the stored password/token to the authenticated settings page on demand. */
  async revealCredentials() {
    const credentials = await this.loadCredentials()
    if (!credentials) return { password: '', token: '' }
    return {
      password: text(credentials.password),
      token: text(credentials.token),
    }
  }

  /** Save non-secret flow settings. */
  async saveSettings(payload) {
    const current = this.getConfig()
    const merged = { ...current }
    if (isRecord(payload)) {
      for (const key of Object.keys(DEFAULT_CONFIG)) {
        if (key in payload) merged[key] = payload[key]
      }
    }
    const config = normalizeConfig(merged)
    await this.store.patch({ config })
    if (current.repoPath !== config.repoPath) {
      this.workspaceCache = { at: 0, path: '', value: null }
    }
    if (this.credentials) this.client = clientFromCredentials(this.credentials, config)
    this.diagnostics = this.diagnostics.filter(item => item.level !== 'error')
    this.cache = { at: 0, data: null }
    return this.snapshot(true)
  }

  /** Remove stored credentials. */
  async logout() {
    await this.credentialsAdapter.clear()
    this.credentials = null
    this.client = null
    this.user = null
    this.project = null
    this.cache = { at: 0, data: null }
    this.workflow = {
      ...initialWorkflow(),
      message: '已退出 GitLab',
      events: this.workflow.events.slice(-20),
    }
    this.selectedPipelineId = null
    await this.store.patch({ selectedPipelineId: null })
    await this.persist()
    return this.snapshot(true)
  }

  /** Select a board pipeline manually. */
  async selectPipeline(pipelineId) {
    const id = Number(pipelineId)
    if (!Number.isFinite(id) || id <= 0) throw flowError('invalid-pipeline', '流水线 ID 无效')
    this.selectedPipelineId = id
    this.workflow.pipelineId = id
    this.cache = { at: 0, data: null }
    await this.persist()
    return this.snapshot(true)
  }

  /** Start the full workflow from the beginning. */
  async startFlow() {
    return this.runFlow(false)
  }

  /** Continue after an awaiting-fix pause. */
  async continueFlow() {
    return this.runFlow(true)
  }

  /** Start or continue the run. */
  async runFlow(isContinue) {
    if (this.runningPromise) {
      // A terminal/awaiting-fix state can become visible a tick before the
      // previous runner promise settles. Wait for that tiny window instead of
      // rejecting the user's immediate Continue click.
      if (this.workflow.state === 'running') throw flowError('flow-busy', '全流程正在运行，请先等待或中止')
      try {
        await this.runningPromise
      } catch {
        // the previous run already reported its failure
      }
      if (this.runningPromise) throw flowError('flow-busy', '全流程正在运行，请先等待或中止')
    }
    const config = this.getConfig()
    validateFlowConfig(config)
    await this.loadCredentials(true)
    if (!this.credentials?.baseUrl) throw flowError('not-logged-in', '请先登录 GitLab')
    if (!this.client) throw flowError('not-logged-in', 'GitLab 登录已失效，请重新登录')
    if (isContinue && this.workflow.state !== 'awaiting-fix' && this.workflow.state !== 'failed') {
      throw flowError('not-awaiting-fix', '当前流程不在等待修复状态，无法继续')
    }
    if (!isContinue && this.workflow.state === 'running') throw flowError('flow-busy', '全流程正在运行')
    this.selectedPipelineId = null
    this.abortController = new AbortController()
    const signal = this.abortController.signal
    const previous = this.workflow
    this.workflow = {
      ...initialWorkflow(),
      state: 'running',
      stage: 'local',
      runId: makeRunId(),
      startedAt: nowMs(),
      updatedAt: nowMs(),
      // A fresh run starts a new delivery; only "continue after fix" keeps the
      // branch/commit/MR it is repairing.
      branch: isContinue ? previous.branch ?? null : null,
      commitSha: isContinue ? previous.commitSha ?? null : null,
      mrIid: isContinue ? previous.mrIid ?? null : null,
      pipelineId: isContinue ? previous.pipelineId ?? null : null,
      events: [...previous.events.slice(-20), {
        at: nowMs(),
        level: 'info',
        text: isContinue ? '继续修复并重试全流程' : '开始全流程',
      }],
    }
    this.workflow.stages = this.workflow.stages.map(stage => ({ ...stage, status: 'pending', detail: '' }))
    this.event('info', isContinue ? '收到继续指令' : '收到开始指令')
    await this.persist()
    this.runningPromise = this.executeFlow(signal, isContinue)
      .catch(async error => {
        if (signal.aborted) {
          this.workflow.state = 'aborted'
          this.workflow.message = '流程已被中止'
          this.workflow.updatedAt = nowMs()
          this.event('warn', '流程已被中止')
          await this.persist()
          return
        }
        if (error instanceof FlowError) {
          await this.failStage(
            this.workflow.stage === 'idle' ? 'ci-test' : this.workflow.stage,
            error.code,
            error.message,
            error.fixable === true,
          )
          return
        }
        await this.fail(`流程异常终止：${errorText(error)}`)
      })
      .finally(() => {
        this.runningPromise = null
        this.abortController = null
        void this.persist()
      })
    return this.snapshot(true)
  }

  /** Abort a running flow. */
  async abortFlow() {
    if (!this.runningPromise) throw flowError('not-running', '当前没有运行中的流程')
    this.abortController?.abort(new Error('user aborted'))
    this.smoke.stop()
    return this.snapshot(false)
  }

  /**
   * Inspect the configured local checkout: Git validity, origin, current
   * branch, branch inventory and `.gitlab-ci.yml` presence. Cached briefly
   * because the board polls.
   * @param {boolean} [force]
   */
  async getWorkspaceInfo(force = false) {
    const config = this.getConfig()
    const repoPath = text(config.repoPath)
    if (!repoPath) return null
    if (!force && this.workspaceCache.path === repoPath
      && this.workspaceCache.value && nowMs() - this.workspaceCache.at < 5000) {
      return this.workspaceCache.value
    }
    let value
    try {
      const root = await resolveRepo(repoPath)
      const status = await getStatus(root)
      const branches = await listBranches(root)
      const hasGitlabConfig = fs.existsSync(path.join(root, '.gitlab-ci.yml'))
        || fs.existsSync(path.join(root, '.gitlab-ci.yaml'))
      const remoteUrl = sanitizeRemoteUrl(status.remoteUrl)
      const location = remoteToRepoLocation(remoteUrl)
      value = {
        path: root,
        isGitRepo: true,
        remoteUrl,
        repoUrl: location?.repoUrl ?? null,
        projectPath: location?.projectPath ?? null,
        currentBranch: branches.current ?? (status.branch === 'HEAD' ? null : status.branch),
        changeCount: status.changeCount,
        hasGitlabConfig,
        branches: { local: branches.local, remote: branches.remote, all: branches.all },
        error: null,
      }
    } catch (error) {
      value = {
        path: repoPath,
        isGitRepo: false,
        remoteUrl: '',
        repoUrl: null,
        projectPath: null,
        currentBranch: null,
        changeCount: null,
        hasGitlabConfig: false,
        branches: { local: [], remote: [], all: [] },
        error: error instanceof Error ? error.message : String(error),
      }
    }
    this.workspaceCache = { at: nowMs(), path: repoPath, value }
    return value
  }

  /** Store a locally picked checkout (git toplevel) and inspect it. */
  async saveWorkspace(inputPath) {
    const repoPath = text(inputPath)
    if (!repoPath) throw flowError('missing-repo-path', '请选择本地 Git 工作目录')
    const root = await resolveRepo(repoPath)
    const config = this.getConfig()
    config.repoPath = root
    await this.store.patch({ config })
    this.workspaceCache = { at: 0, path: '', value: null }
    this.cache = { at: 0, data: null }
    const workspace = await this.getWorkspaceInfo(true)
    return workspace
  }

  /** Reload the workspace only. */
  async inspectWorkspace(inputPath) {
    if (text(inputPath)) return this.saveWorkspace(inputPath)
    return this.getWorkspaceInfo(true)
  }

  /** Manually check out a local or remote branch and keep the checkout current. */
  async switchWorkspaceBranch(branch) {
    if (this.runningPromise) throw flowError('flow-busy', '全流程运行中，不能切换分支')
    const config = this.getConfig()
    if (!config.repoPath) throw flowError('missing-repo-path', '请先选择本地 Git 工作目录')
    const root = await resolveRepo(config.repoPath)
    const result = await switchBranch(root, branch)
    // A manual branch choice replaces an explicitly configured source branch;
    // the next flow then works on the branch the user selected.
    config.sourceBranch = ''
    await this.store.patch({ config })
    this.workspaceCache = { at: 0, path: '', value: null }
    this.cache = { at: 0, data: null }
    return { branch: result.branch, workspace: await this.getWorkspaceInfo(true) }
  }

  /**
   * Verify that the checkout's origin points at the configured GitLab project.
   * Local-path and file remotes are trusted (mirrors/tests cannot be compared);
   * HTTP(S)/SSH remotes must name the same host and project path.
   * @param {string} remoteUrl
   */
  checkOrigin(remoteUrl) {
    const raw = text(remoteUrl)
    if (!raw) return
    if (/^(file:|\.{0,2}[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(raw)) return
    let host = ''
    let remotePath = ''
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      try {
        const url = new URL(raw)
        host = url.hostname.toLowerCase()
        remotePath = decodeURIComponent(url.pathname)
      } catch {
        return
      }
    } else {
      const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(raw)
      if (!scp) return
      host = scp[1].toLowerCase()
      remotePath = scp[2]
    }
    const credentials = this.credentials ?? {}
    const expectedPath = text(credentials.projectPath).replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
    const actualPath = remotePath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').toLowerCase()
    const expected = expectedPath.toLowerCase()
    let expectedHost = ''
    try {
      expectedHost = new URL(text(credentials.baseUrl)).hostname.toLowerCase()
    } catch {
      expectedHost = ''
    }
    const pathMatches = actualPath === expected
      || actualPath.endsWith(`/${expected}`)
      || expected.endsWith(`/${actualPath}`)
    if (expectedHost && host && host !== expectedHost) {
      throw flowError(
        'origin-mismatch',
        `本地仓库 origin 指向 ${host}，与已登录的 GitLab（${expectedHost}）不一致。请在设置中把仓库路径改为本项目检出，或修改 origin 后重试。`,
      )
    }
    if (expected && !pathMatches) {
      throw flowError(
        'origin-mismatch',
        `本地仓库 origin 的项目路径（${actualPath || '(空)'}）与登录项目（${expected}）不一致。请把仓库路径改为本项目检出，避免把代码推到错误的仓库。`,
      )
    }
  }

  /** The actual step sequence. Throws FlowError with `fixable` to park. */
  async executeFlow(signal, isContinue) {
    const config = this.getConfig()
    const credentials = this.credentials ?? {}
    const previousSha = this.workflow.commitSha
    const throwIfAborted = () => {
      if (signal.aborted) throw flowError('aborted', '流程已中止', { status: 499 })
    }

    // ---- local changes -----------------------------------------------------
    this.setStage('local', '检查本地仓库改动')
    const root = await resolveRepo(config.repoPath)
    let status = await getStatus(root)
    this.lastGitStatus = status
    this.checkOrigin(status.remoteUrl)
    const targetName = config.targetBranch
    if (status.changeCount === 0 && (status.branch === targetName || status.branch === 'HEAD')) {
      throw flowError(
        'no-changes',
        `工作区没有改动（当前在目标分支 ${status.branch}）。请先修改代码并保存，再开始全流程。`,
        { fixable: true },
      )
    }
    let branchInfo = { branch: status.branch, created: false }
    this.passStage('local', `${status.changeCount} 个文件改动，当前分支 ${status.branch}`)
    throwIfAborted()

    // ---- local sandbox smoke test -----------------------------------------
    this.setStage('smoke', config.smokeCommand)
    const smokeResult = await this.smoke.run({
      repoPath: root,
      command: config.smokeCommand,
      timeoutMs: config.smokeTimeoutMs,
    })
    throwIfAborted()
    if (!smokeResult.ok) {
      const snippet = tailText(stripAnsi(smokeResult.output ?? ''), 1500).text
      const failure = smokeResult.error
        ? String(smokeResult.error)
        : `退出码 ${smokeResult.exitCode ?? '超时'}`
      const reason = `本地沙箱烟测失败（${failure}）。\n${snippet || '没有输出'}`
      throw flowError('smoke-failed', reason, { fixable: true, code: 'smoke-failed' })
    }
    this.passStage('smoke', `用时 ${Math.round(smokeResult.durationMs / 1000)} 秒`)
    throwIfAborted()

    // ---- commit ------------------------------------------------------------
    this.setStage('commit', '提交工作区改动')
    branchInfo = await prepareBranch(root, config)
    this.workflow.branch = branchInfo.branch
    status = await getStatus(root)
    if (status.changeCount === 0 && !status.headSha) {
      throw flowError('no-changes', '工作区没有改动，也没有可提交的提交', { fixable: true })
    }
    const commit = await commitAll(root, config.commitMessage || `chore: gitlab flow ${new Date().toLocaleString('zh-CN')}`)
    if (commit.sha) this.workflow.commitSha = commit.sha
    if (isContinue && !commit.committed && (status.headSha ?? null) === (previousSha ?? null)) {
      const resumed = await this.resumeExistingRun(signal)
      if (resumed) return
      throw flowError(
        'no-new-commit',
        '继续修复后没有检测到新的代码改动或提交，且当前合并请求/流水线尚未达到成功状态。请先修复代码并确认 git status 有改动；如果只是 CI 基础设施失败，可点击“重试失败任务”，成功后再点“继续修复并重试”。',
        { fixable: true },
      )
    }
    if (commit.committed) this.passStage('commit', `${branchInfo.created ? '新建分支' : '分支'} ${branchInfo.branch}，提交 ${commit.sha?.slice(0, 8) ?? ''}`)
    else this.passStage('commit', `没有新的改动，沿用提交 ${status.headSha?.slice(0, 8) ?? ''}`)
    throwIfAborted()

    // ---- push --------------------------------------------------------------
    this.setStage('push', `推送 ${branchInfo.branch} 到 origin`)
    const push = await pushBranch(root, branchInfo.branch, {
      username: text(credentials.username),
      password: text(credentials.password),
      token: text(credentials.token),
    })
    this.passStage('push', push.auth ? '已通过 HTTPS 凭据推送' : '已推送')
    this.event('info', `推送完成：${branchInfo.branch}`)
    throwIfAborted()

    // ---- merge request -----------------------------------------------------
    this.setStage('mr', '创建或复用合并请求')
    const mr = await this.ensureMergeRequest(config, branchInfo.branch, commit.sha ?? status.headSha)
    this.workflow.mrIid = Number(mr.iid)
    this.passStage('mr', `合并请求 !${mr.iid}`)
    this.event('success', `合并请求 !${mr.iid} 已就绪：${text(mr.web_url)}`)
    throwIfAborted()

    // ---- CI tests ----------------------------------------------------------
    this.setStage('ci-test', '等待 CI 流水线')
    const pipeline = await this.ensurePipeline(mr, signal)
    this.workflow.pipelineId = pipeline.id
    await this.persist()
    await this.waitForTests(pipeline.id, signal)
    throwIfAborted()

    // ---- build -------------------------------------------------------------
    this.setStage('build', '等待构建与制品')
    await this.waitForBuild(pipeline.id, signal)
    throwIfAborted()

    // ---- merge -------------------------------------------------------------
    this.setStage('merge', config.autoMerge ? '构建成功，自动合并' : '自动合并已关闭')
    if (config.autoMerge) {
      const currentMr = await this.client.getMergeRequest(credentials.projectId, this.workflow.mrIid)
      const headSha = text(currentMr?.sha) || text(mr.sha)
      await this.mergeMergeRequest(this.workflow.mrIid, headSha)
      await this.waitForMerged(signal)
      this.passStage('merge', '已自动合并')
    } else {
      this.passStage('merge', '已跳过自动合并（设置中关闭）')
    }
    await this.succeed()
  }

  /** Find or create the MR for the pushed branch. */
  async ensureMergeRequest(config, branch, sha) {
    const credentials = this.credentials ?? {}
    const projectId = credentials.projectId
    if (!projectId) throw flowError('not-logged-in', 'GitLab 项目信息缺失，请重新登录')
    const existing = await this.client.listMergeRequests(projectId, { state: 'opened', sourceBranch: branch, perPage: 5 })
    if (Array.isArray(existing) && existing.length > 0) {
      const mr = [...existing].sort((a, b) => (Number(b.iid) || 0) - (Number(a.iid) || 0))[0]
      if (isRecord(mr)) {
        if (text(mr.source_branch) === branch && text(mr.target_branch) === config.targetBranch) return mr
      }
    }
    const title = text(config.commitMessage) || `dsh: ${branch}`
    const created = await this.client.createMergeRequest(projectId, {
      sourceBranch: branch,
      targetBranch: config.targetBranch,
      title,
      description: `由 DeepSeek Harness GitLab 流水线插件创建。\n\nHead: ${sha ?? ''}`,
      removeSourceBranch: true,
    })
    if (!isRecord(created)) throw flowError('mr-create-failed', 'GitLab 未返回创建的合并请求')
    return created
  }

  /** Wait for the MR pipeline to appear (CI is only visible after the MR exists). */
  async ensurePipeline(mr, signal) {
    const credentials = this.credentials ?? {}
    const projectId = credentials.projectId
    const started = nowMs()
    let lastError = null
    while (nowMs() - started < 120000) {
      if (signal.aborted) throw flowError('aborted', '流程已中止', { status: 499 })
      let current = null
      try {
        current = await this.client.getMergeRequest(projectId, mr.iid)
      } catch (error) {
        lastError = error
      }
      const head = isRecord(current?.head_pipeline) ? current.head_pipeline : isRecord(current?.pipeline) ? current.pipeline : null
      if (head?.id) return normalizePipeline(head)
      try {
        const pipelines = await this.client.getMergeRequestPipelines(projectId, mr.iid)
        if (Array.isArray(pipelines) && pipelines.length > 0) {
          const newest = [...pipelines].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))[0]
          if (newest?.id) return normalizePipeline(newest)
        }
      } catch (error) {
        lastError = error
      }
      await sleep(3000, signal)
    }
    throw flowError(
      'ci-not-started',
      `合并请求 !${mr.iid} 已创建，但 120 秒内没有看到 CI 流水线。请确认仓库已配置 .gitlab-ci.yml 且当前分支会触发流水线${lastError ? `（${lastError.message}）` : ''}`,
      { fixable: false },
    )
  }

  /** Fetch the pipeline plus jobs. */
  async readPipeline(pipelineId, signal) {
    const credentials = this.credentials ?? {}
    const projectId = credentials.projectId
    const rawPipeline = await this.client.getPipeline(projectId, pipelineId, { signal })
    const jobs = (await this.client.getPipelineJobs(projectId, pipelineId, { signal })).map(normalizeJob)
    const evaluation = evaluatePipeline(jobs, this.getConfig())
    this.lastEvaluation = evaluation
    const pipeline = normalizePipeline(rawPipeline)
    this.cache = { at: 0, data: null }
    return { pipeline, jobs, evaluation }
  }

  /** Play manual jobs once per run. */
  async playManualJobs(jobs, played) {
    const config = this.getConfig()
    if (!config.autoPlayBuild) return
    for (const job of jobs) {
      if (job.status !== 'manual' || played.has(job.id)) continue
      played.add(job.id)
      try {
        await this.client.jobAction(this.credentials.projectId, job.id, 'play')
        this.event('info', `已自动运行手动 Job：${job.name} (#${job.id})`)
      } catch (error) {
        this.diag('warn', `运行手动 Job ${job.name} 失败：${errorText(error)}`)
      }
    }
  }

  /** Poll until functional and full test stages pass. */
  async waitForTests(pipelineId, signal) {
    const config = this.getConfig()
    const started = nowMs()
    const played = new Set()
    let lastMessage = ''
    while (nowMs() - started < config.ciTimeoutMs) {
      if (signal.aborted) throw flowError('aborted', '流程已中止', { status: 499 })
      const { pipeline, jobs, evaluation } = await this.readPipeline(pipelineId, signal)
      this.cache = { at: 0, data: null }
      const running = evaluation.stageNames.filter(name => {
        const stage = evaluation.stages.find(item => item.name === name)
        return stage && ['running', 'pending', 'manual'].includes(stage.status)
      })
      const detail = evaluation.testFound
        ? `${evaluation.functionalStage ?? '未配置功能测试'} / ${evaluation.fullStage ?? '未配置全量测试'}；流水线 ${pipeline.status}`
        : `未匹配到配置的测试阶段，流水线 ${pipeline.status}`
      if (detail !== lastMessage) {
        lastMessage = detail
        this.event('info', `CI 测试中：${detail}`)
        this.passStage('mr')
        this.setStage('ci-test', detail)
        await this.persist()
      }
      const failed = evaluation.testFailedJobs
      if (failed.length > 0) {
        const names = failed.map(job => `${job.name}(#${job.id},${job.status})`).join('、')
        const extra = failed[0]?.webUrl ? `\n查看日志：${failed[0].webUrl}` : ''
        throw flowError('ci-test-failed', `CI 功能/全量测试失败：${names}${extra}`, { fixable: true })
      }
      await this.playManualJobs([...evaluation.functionalJobs, ...evaluation.fullJobs], played)
      const blockedManualTest = evaluation.testManualJobs.filter(job => !job.allowFailure)
      if (!config.autoPlayBuild && blockedManualTest.length > 0
        && evaluation.testPendingCount === blockedManualTest.length) {
        const names = blockedManualTest.map(job => `${job.name}(#${job.id})`).join('、')
        throw flowError('manual-job-blocked', `测试阶段包含未运行的手动 Job：${names}。请在 GitLab 中点击运行，或在设置中开启“自动运行手动 Job”。`, { fixable: true })
      }
      if (evaluation.testFound && evaluation.testOk) {
        this.passStage('ci-test', `功能测试 ${evaluation.functionalStage ?? '-'} / 全量测试 ${evaluation.fullStage ?? '-'} 全部通过`)
        return
      }
      if (!evaluation.testFound && pipeline.status === 'success') {
        this.passStage('ci-test', '未匹配到测试阶段，按流水线成功处理')
        return
      }
      if (!evaluation.testFound && ['failed', 'canceled'].includes(pipeline.status)) {
        throw flowError('ci-test-failed', `流水线 ${pipeline.status}，且未匹配到测试阶段`, { fixable: true })
      }
      if (['failed', 'canceled'].includes(pipeline.status) && evaluation.testPendingCount === 0) {
        throw flowError('ci-test-failed', `流水线 ${pipeline.status}，测试阶段未全部通过`, { fixable: true })
      }
      if (running.length > 0) this.lastEvaluation = evaluation
      await sleep(config.pollIntervalMs, signal)
    }
    throw flowError('ci-timeout', `等待 CI 测试超过 ${Math.round(config.ciTimeoutMs / 60000)} 分钟，流水线仍在运行`, { fixable: false })
  }

  /** Poll until the build stage succeeds with artifacts. */
  async waitForBuild(pipelineId, signal) {
    const config = this.getConfig()
    const started = nowMs()
    const played = new Set()
    let lastMessage = ''
    while (nowMs() - started < config.ciTimeoutMs) {
      if (signal.aborted) throw flowError('aborted', '流程已中止', { status: 499 })
      const { pipeline, evaluation } = await this.readPipeline(pipelineId, signal)
      const detail = evaluation.buildStage
        ? `构建阶段 ${evaluation.buildStage}；流水线 ${pipeline.status}`
        : `未找到构建阶段 ${config.buildStage}`
      if (detail !== lastMessage) {
        lastMessage = detail
        this.setStage('build', detail)
        await this.persist()
      }
      if (evaluation.buildFailedJobs.length > 0) {
        const job = evaluation.buildFailedJobs[0]
        throw flowError('build-failed', `构建失败：${job.name}(#${job.id})，请检查构建日志`, { fixable: true })
      }
      await this.playManualJobs(evaluation.buildJobs, played)
      const blockedManualBuild = evaluation.buildManualJobs.filter(job => !job.allowFailure)
      if (!config.autoPlayBuild && blockedManualBuild.length > 0
        && evaluation.buildPendingCount === blockedManualBuild.length) {
        const names = blockedManualBuild.map(job => `${job.name}(#${job.id})`).join('、')
        throw flowError('manual-job-blocked', `构建阶段包含未运行的手动 Job：${names}。请在看板中点击运行，或在设置中开启“自动运行手动 Job”。`, { fixable: true })
      }
      if (evaluation.buildStage && evaluation.buildOk) {
        if (!evaluation.hasArtifacts) {
          throw flowError('build-artifacts-missing', `构建阶段 ${evaluation.buildStage} 已通过，但没有找到构建产物；请确认 Job 配置了 artifacts`, { fixable: true })
        }
        const artifactJob = evaluation.artifactJob
        this.passStage('build', `构建 Job ${artifactJob?.name ?? ''} 成功，产物 ${artifactJob?.artifactsFile?.filename ?? artifactJob?.artifacts?.[0]?.filename ?? ''}`)
        return
      }
      if (!evaluation.buildStage) {
        if (pipeline.status === 'success') {
          const artifactJobs = evaluation.testJobs.filter(job => job.artifacts.length > 0 || job.artifactsFile)
          if (artifactJobs.length > 0) {
            this.passStage('build', `未找到独立构建阶段，使用带产物的 Job ${artifactJobs[0].name}`)
            return
          }
        }
        if (['failed', 'canceled'].includes(pipeline.status)) {
          throw flowError('build-failed', `未找到构建阶段 ${config.buildStage}，且流水线 ${pipeline.status}`, { fixable: true })
        }
      }
      await sleep(config.pollIntervalMs, signal)
    }
    throw flowError('ci-timeout', `等待构建超过 ${Math.round(config.ciTimeoutMs / 60000)} 分钟`, { fixable: false })
  }

  /**
   * Continue a parked run without a new commit (CI retried in GitLab, a
   * blocked merge resolved manually, or the MR already merged). Returns true
   * when the run reached a terminal success; throws the same fixable errors a
   * normal wait would, and returns false when no pipeline can be reused.
   */
  async resumeExistingRun(signal) {
    const credentials = this.credentials ?? {}
    const projectId = credentials.projectId
    if (!projectId || !this.workflow.mrIid) return false
    let mr = null
    try {
      mr = await this.client.getMergeRequest(projectId, this.workflow.mrIid)
    } catch {
      return false
    }
    if (text(mr?.state) === 'merged') {
      this.workflow.pipelineId = this.workflow.pipelineId ?? null
      await this.succeed()
      return true
    }
    const head = isRecord(mr?.head_pipeline) ? mr.head_pipeline : isRecord(mr?.pipeline) ? mr.pipeline : null
    let pipelineId = this.workflow.pipelineId
      ?? (head ? Number(head.id) : null)
    if (!pipelineId) {
      try {
        const pipelines = await this.client.getMergeRequestPipelines(projectId, this.workflow.mrIid)
        if (Array.isArray(pipelines) && pipelines.length > 0) {
          pipelineId = Number([...pipelines].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))[0]?.id) || null
        }
      } catch {
        pipelineId = null
      }
    }
    if (!pipelineId) return false
    this.workflow.pipelineId = pipelineId
    this.event('info', `没有新的提交，复用合并请求 !${this.workflow.mrIid} 的流水线 #${pipelineId}`)
    this.setStage('ci-test', '复用当前流水线（没有新提交）')
    await this.waitForTests(pipelineId, signal)
    this.setStage('build', '复用当前流水线（没有新提交）')
    await this.waitForBuild(pipelineId, signal)
    const config = this.getConfig()
    this.setStage('merge', config.autoMerge ? '构建成功，自动合并' : '自动合并已关闭')
    if (config.autoMerge) {
      const current = await this.client.getMergeRequest(projectId, this.workflow.mrIid)
      await this.mergeMergeRequest(this.workflow.mrIid, text(current?.sha) || text(mr?.sha))
      await this.waitForMerged(signal)
      this.passStage('merge', '已自动合并')
    } else {
      this.passStage('merge', '已跳过自动合并（设置中关闭）')
    }
    await this.succeed()
    return true
  }

  /**
   * Merge the MR with a pinned head sha.
   * @param {number} iid
   * @param {string} [sha]
   * @param {{ requireBuild?: boolean }} [options] when true, refuse unless the
   *   MR's current pipeline has green test stages and a finished build/artifact
   */
  async mergeMergeRequest(iid, sha, options = {}) {
    const credentials = this.credentials ?? {}
    const projectId = credentials.projectId
    if (!projectId) throw flowError('not-logged-in', 'GitLab 项目信息缺失')
    if (options.requireBuild) {
      const projectMr = await this.client.getMergeRequest(projectId, iid)
      if (text(projectMr?.state) === 'merged') return projectMr
      if (text(projectMr?.state) !== 'opened') {
        throw flowError('mr-not-open', '合并请求已关闭，无法合并')
      }
      if (sha && text(projectMr?.sha) && text(projectMr.sha) !== sha) {
        throw flowError('stale-head', '合并请求已有新提交，请刷新后再合并', { fixable: true })
      }
      const head = isRecord(projectMr?.head_pipeline) ? projectMr.head_pipeline : isRecord(projectMr?.pipeline) ? projectMr.pipeline : null
      let pipelineId = head ? Number(head.id) : null
      if (!pipelineId) {
        try {
          const pipelines = await this.client.getMergeRequestPipelines(projectId, iid)
          if (Array.isArray(pipelines) && pipelines.length > 0) {
            pipelineId = Number([...pipelines].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))[0]?.id) || null
          }
        } catch {
          pipelineId = null
        }
      }
      if (!pipelineId) throw flowError('build-not-ready', '合并请求还没有 CI 流水线，构建通过后才能合并', { fixable: true })
      const { pipeline, evaluation } = await this.readPipeline(pipelineId)
      if (text(projectMr?.sha) && text(pipeline.sha) && text(projectMr.sha) !== text(pipeline.sha)) {
        throw flowError('build-not-ready', '合并请求的最新提交还没有对应的构建结果，请等待流水线完成', { fixable: true })
      }
      if (evaluation.testFound && !evaluation.testOk) {
        throw flowError('build-not-ready', '功能/全量测试尚未全部通过，构建通过后才能合并', { fixable: true })
      }
      if (!evaluation.buildStage || !evaluation.buildOk || !evaluation.hasArtifacts) {
        throw flowError('build-not-ready', '构建尚未成功或没有构建产物，构建通过后才能合并', { fixable: true })
      }
    }
    try {
      const mr = await this.client.mergeMergeRequest(projectId, iid, { sha, removeSourceBranch: true })
      return mr
    } catch (error) {
      if (error instanceof Error) {
        throw flowError('merge-failed', `自动合并失败：${error.message}`, { fixable: true })
      }
      throw flowError('merge-failed', '自动合并失败', { fixable: true })
    }
  }

  /** Poll until the MR reports merged. */
  async waitForMerged(signal) {
    const credentials = this.credentials ?? {}
    const started = nowMs()
    while (nowMs() - started < 120000) {
      if (signal.aborted) throw flowError('aborted', '流程已中止', { status: 499 })
      try {
        const mr = await this.client.getMergeRequest(credentials.projectId, this.workflow.mrIid)
        if (text(mr?.state) === 'merged') return true
        if (mr?.has_conflicts === true) throw flowError('merge-conflict', '合并请求存在冲突，无法自动合并', { fixable: true })
      } catch (error) {
        if (error instanceof Error && /合并请求/.test(error.message)) throw error
      }
      await sleep(3000, signal)
    }
    throw flowError('merge-timeout', '已请求合并，但 120 秒内未确认合并完成，请在 GitLab 中检查', { fixable: true })
  }

  /** Run the local smoke test only. */
  async runSmokeOnly() {
    if (this.runningPromise) throw flowError('flow-busy', '全流程运行中，烟测由流程负责')
    const config = this.getConfig()
    if (!config.repoPath) throw flowError('missing-repo-path', '请先在设置中填写本地 Git 仓库路径')
    if (!config.smokeCommand) throw flowError('missing-smoke-command', '请先在设置中填写本地烟测命令')
    const promise = this.smoke.run({
      repoPath: config.repoPath,
      command: config.smokeCommand,
      timeoutMs: config.smokeTimeoutMs,
    })
    promise.then(result => {
      this.workflow.stages = this.workflow.stages.map(stage => (stage.id === 'smoke'
        ? { ...stage, status: result.ok ? 'passed' : 'failed', detail: result.ok ? '手动烟测通过' : '手动烟测失败' }
        : stage))
      this.workflow.updatedAt = nowMs()
      this.event(result.ok ? 'success' : 'warn', result.ok ? '手动烟测通过' : '手动烟测失败')
      void this.persist()
    }).catch(error => {
      this.diag('warn', `手动烟测失败：${errorText(error)}`)
    })
    return this.snapshot(false)
  }

  /** GitLab job operations from the board. */
  async jobAction(jobId, operation) {
    await this.loadCredentials()
    const credentials = this.credentials ?? {}
    if (!this.client || !credentials.projectId) throw flowError('not-logged-in', '请先登录 GitLab')
    const id = Number(jobId)
    if (!Number.isFinite(id) || id <= 0) throw flowError('invalid-job', 'Job ID 无效')
    const result = await this.client.jobAction(credentials.projectId, id, operation)
    this.cache = { at: 0, data: null }
    void this.refresh(true).catch(() => {})
    const labels = { cancel: '已取消', retry: '已重新运行', play: '已启动' }
    return { message: `Job #${id} ${labels[operation] ?? '已操作'}`, job: isRecord(result) ? normalizeJob(result) : null }
  }

  /** Retry failed jobs of the current pipeline. */
  async retryPipeline(pipelineId) {
    await this.loadCredentials()
    const credentials = this.credentials ?? {}
    if (!this.client || !credentials.projectId) throw flowError('not-logged-in', '请先登录 GitLab')
    const id = Number(pipelineId) || this.selectedPipelineId || this.workflow.pipelineId
    if (!id) throw flowError('invalid-pipeline', '没有可重试的流水线')
    await this.client.retryPipeline(credentials.projectId, id)
    this.cache = { at: 0, data: null }
    return { message: `流水线 #${id} 的失败 Job 已重新运行` }
  }

  /** Read a job trace, including the job's current status for log auto-refresh. */
  async getJobLog(jobId, options = {}) {
    await this.loadCredentials()
    const credentials = this.credentials ?? {}
    if (!this.client || !credentials.projectId) throw flowError('not-logged-in', '请先登录 GitLab')
    const id = Number(jobId)
    if (!Number.isFinite(id) || id <= 0) throw flowError('invalid-job', 'Job ID 无效')
    const trace = await this.client.getJobTrace(credentials.projectId, id, { tailBytes: options.tailBytes })
    let status = null
    try {
      const job = await this.client.getJob(credentials.projectId, id)
      status = isRecord(job) ? text(job.status) : null
    } catch {
      // The trace is still useful when the job detail read fails.
    }
    return { kind: 'job', jobId: id, status, ...trace }
  }

  /** Read a job's artifact list (fresh from GitLab). */
  async artifactInfo(jobId) {
    await this.loadCredentials()
    const credentials = this.credentials ?? {}
    if (!this.client || !credentials.projectId) throw flowError('not-logged-in', '请先登录 GitLab')
    const job = await this.client.getJob(credentials.projectId, Number(jobId))
    return normalizeJob(job)
  }

  /**
   * Open an artifact for the browser proxy.
   * @param {{ jobId: number, artifactPath?: string }} input
   */
  async openArtifact(input) {
    await this.loadCredentials()
    const credentials = this.credentials ?? {}
    if (!this.client || !credentials.projectId) throw flowError('not-logged-in', '请先登录 GitLab')
    const jobId = Number(input.jobId)
    if (!Number.isFinite(jobId) || jobId <= 0) throw flowError('invalid-job', 'Job ID 无效')
    const artifactPath = text(input.artifactPath)
    return this.client.openArtifact(credentials.projectId, jobId, artifactPath)
  }

  /** Release timers and child processes. */
  dispose() {
    this.disposed = true
    try {
      this.abortController?.abort(new Error('plugin disposed'))
    } catch {
      // ignore
    }
    this.smoke.dispose()
  }
}

export { STAGE_DEFS, initialWorkflow }
