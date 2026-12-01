/**
 * Durable plugin state: non-secret configuration, the last workflow run and
 * the last smoke result. Secrets live in ctx.credentials, never here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from './util.js'

const VERSION = 1

/**
 * @typedef {object} StoredWorkflow
 * @property {string} state
 * @property {string} stage
 * @property {string} message
 * @property {number|null} startedAt
 * @property {number|null} updatedAt
 * @property {string|null} runId
 * @property {Array<{ at:number, level:string, text:string }>} events
 * @property {string|null} branch
 * @property {string|null} commitSha
 * @property {number|null} mrIid
 * @property {number|null} pipelineId
 * @property {{stage:string,code:string,reason:string}|null} awaitingFix
 */

/** Keep a stored payload small and deterministic. */
function normalizeStoredWorkflow(value) {
  const source = isRecord(value) ? value : {}
  const events = Array.isArray(source.events)
    ? source.events
        .filter(event => isRecord(event) && typeof event.text === 'string')
        .slice(-200)
        .map(event => ({
          at: Number.isFinite(event.at) ? event.at : Date.now(),
          level: ['info', 'warn', 'error', 'success'].includes(event.level) ? event.level : 'info',
          text: event.text.slice(0, 2000),
        }))
    : []
  const awaitingFix = isRecord(source.awaitingFix)
    ? {
        stage: typeof source.awaitingFix.stage === 'string' ? source.awaitingFix.stage : 'ci-test',
        code: typeof source.awaitingFix.code === 'string' ? source.awaitingFix.code : 'fix-required',
        reason: typeof source.awaitingFix.reason === 'string' ? source.awaitingFix.reason : '',
      }
    : null
  return {
    state: typeof source.state === 'string' ? source.state : 'idle',
    stage: typeof source.stage === 'string' ? source.stage : 'idle',
    message: typeof source.message === 'string' ? source.message : '',
    startedAt: Number.isFinite(source.startedAt) ? source.startedAt : null,
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : null,
    runId: typeof source.runId === 'string' ? source.runId : null,
    events,
    branch: typeof source.branch === 'string' ? source.branch : null,
    commitSha: typeof source.commitSha === 'string' ? source.commitSha : null,
    mrIid: Number.isFinite(source.mrIid) ? source.mrIid : null,
    pipelineId: Number.isFinite(source.pipelineId) ? source.pipelineId : null,
    awaitingFix,
  }
}

/** Normalize a stored smoke result. */
function normalizeStoredSmoke(value) {
  const source = isRecord(value) ? value : {}
  return {
    status: ['idle', 'running', 'passed', 'failed'].includes(source.status) ? source.status : 'idle',
    command: typeof source.command === 'string' ? source.command : '',
    startedAt: Number.isFinite(source.startedAt) ? source.startedAt : null,
    finishedAt: Number.isFinite(source.finishedAt) ? source.finishedAt : null,
    exitCode: Number.isFinite(source.exitCode) ? source.exitCode : null,
    durationMs: Number.isFinite(source.durationMs) ? source.durationMs : null,
    output: typeof source.output === 'string' ? source.output.slice(-6000) : '',
    truncated: source.truncated === true,
  }
}

/** Atomic JSON file store with serialized writes. */
export class StateStore {
  /**
   * @param {string} directory plugin data directory
   * @param {{ logger?: { warn: Function, info?: Function } }} [options]
   */
  constructor(directory, options = {}) {
    this.directory = directory
    this.file = path.join(directory, 'state.json')
    this.logger = options.logger
    this.data = {
      version: VERSION,
      config: {},
      selectedPipelineId: null,
      workflow: null,
      smoke: null,
    }
    this.loaded = false
    this.writeQueue = Promise.resolve()
    this.pendingWrite = null
  }

  /** Load state from disk. Missing or corrupt files start empty. */
  async load() {
    if (this.loaded) return this.data
    this.loaded = true
    try {
      const raw = await fs.promises.readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (isRecord(parsed)) {
        this.data = {
          version: VERSION,
          config: isRecord(parsed.config) ? parsed.config : {},
          selectedPipelineId: Number.isFinite(parsed.selectedPipelineId) ? parsed.selectedPipelineId : null,
          workflow: parsed.workflow === null ? null : normalizeStoredWorkflow(parsed.workflow),
          smoke: parsed.smoke === null ? null : normalizeStoredSmoke(parsed.smoke),
        }
        // A run that was interrupted by a Host stop is not still running.
        if (this.data.workflow && this.data.workflow.state === 'running') {
          this.data.workflow = {
            ...this.data.workflow,
            state: 'failed',
            message: '插件重启，上一次流程被中断；请点击“开始全流程”重新运行，或修复代码后点击“放弃并重新开始”。',
            updatedAt: Date.now(),
          }
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger?.warn?.(`[gitlab-flow] cannot read state: ${error?.message ?? error}`)
    }
    return this.data
  }

  /** Current in-memory state (call load first). */
  get() {
    return this.data
  }

  /** Merge and persist a partial state. Returns the merged data. */
  async patch(partial) {
    await this.load()
    this.data = {
      ...this.data,
      ...partial,
      version: VERSION,
    }
    await this.flush()
    return this.data
  }

  /** Persist the current in-memory state. Writes are serialized and coalesced. */
  async flush() {
    if (this.pendingWrite) return this.pendingWrite
    const run = this.writeQueue
      .then(async () => {
        const payload = JSON.stringify(this.data, null, 2)
        await fs.promises.mkdir(this.directory, { recursive: true })
        const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
        await fs.promises.writeFile(temp, payload, 'utf8')
        try {
          await fs.promises.rename(temp, this.file)
        } catch (error) {
          // Windows can report EXDEV/EPERM for a same-directory rename (AV or
          // filesystem filter drivers). A copy is atomic enough for this file.
          if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
          await fs.promises.copyFile(temp, this.file)
          await fs.promises.unlink(temp).catch(() => {})
        }
      })
      .catch(error => {
        this.logger?.warn?.(`[gitlab-flow] cannot write state: ${error?.message ?? error}`)
      })
      .finally(() => {
        if (this.pendingWrite === run) this.pendingWrite = null
      })
    this.pendingWrite = run
    this.writeQueue = run
    return run
  }
}
