/**
 * Local smoke-test runner. Runs the configured command in the local checkout
 * (the "local sandbox" step), streams output into a bounded buffer, enforces a
 * timeout, and exposes a snapshot for the board.
 */
import { spawn } from 'node:child_process'
import { FlowError, flowError, nowMs, tailText, text } from './util.js'

const MAX_BUFFER_BYTES = 2 * 1024 * 1024
const SNAPSHOT_CHARS = 6000
const LOG_CHARS = 200000

/** Shell invocation for one command line, cross-platform. */
function shellCommand(command) {
  if (process.platform === 'win32') {
    return { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
  }
  return { file: '/bin/sh', args: ['-lc', command] }
}

/** Kill a whole process tree. */
function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
}

/** Bounded byte buffer that keeps the newest output. */
class OutputBuffer {
  constructor(limit = MAX_BUFFER_BYTES) {
    this.limit = limit
    this.chunks = []
    this.size = 0
    this.total = 0
  }

  append(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    this.total += buffer.length
    this.chunks.push(buffer)
    this.size += buffer.length
    while (this.size > this.limit && this.chunks.length > 1) {
      const dropped = this.chunks.shift()
      this.size -= dropped.length
    }
  }

  /** @param {number} [maxChars] */
  text(maxChars) {
    const value = Buffer.concat(this.chunks).toString('utf8')
    return maxChars === undefined ? value : value.slice(-maxChars)
  }

  get truncated() {
    return this.total > this.size
  }

  get offset() {
    return this.total
  }
}

/** Runs at most one local smoke test at a time. */
export class SmokeRunner {
  /**
   * @param {{ logger?: { info: Function, warn: Function }, onResult?: (result: object) => void }} [options]
   */
  constructor(options = {}) {
    this.logger = options.logger
    this.onResult = options.onResult
    this.child = null
    this.buffer = new OutputBuffer()
    this.state = {
      status: 'idle',
      command: '',
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      durationMs: null,
      error: null,
    }
    this.promise = null
    this.abortController = null
  }

  /** Whether a run is active. */
  get running() {
    return this.state.status === 'running'
  }

  /**
   * Run the smoke command.
   * @param {{ repoPath: string, command: string, timeoutMs?: number }} input
   * @returns {Promise<{ ok: boolean, exitCode: number|null, output: string, timedOut: boolean, durationMs: number }>}
   */
  run(input) {
    if (this.running) throw flowError('smoke-busy', '本地烟测正在运行，请稍候')
    const command = text(input.command)
    if (!command) throw flowError('missing-smoke-command', '请先在设置中填写本地烟测命令')
    const repoPath = text(input.repoPath)
    if (!repoPath) throw flowError('missing-repo-path', '请先在设置中填写本地 Git 仓库路径')
    const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(1000, input.timeoutMs) : 300000
    this.buffer = new OutputBuffer()
    this.abortController = new AbortController()
    this.state = {
      status: 'running',
      command,
      startedAt: nowMs(),
      finishedAt: null,
      exitCode: null,
      durationMs: null,
      error: null,
    }
    this.promise = new Promise(resolve => {
      const { file, args } = shellCommand(command)
      let timedOut = false
      let settled = false
      const startedAt = nowMs()
      let child
      try {
        child = spawn(file, args, {
          cwd: repoPath,
          shell: false,
          windowsHide: true,
          env: { ...process.env, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        this.state = {
          ...this.state,
          status: 'failed',
          finishedAt: nowMs(),
          durationMs: nowMs() - startedAt,
          error: `无法启动烟测命令：${error?.message ?? error}`,
        }
        const result = { ok: false, exitCode: null, output: '', timedOut: false, durationMs: this.state.durationMs }
        resolve(result)
        this.emitResult(result)
        return
      }
      this.child = child
      const finish = (code, errorMessage) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.abortController?.abort()
        this.child = null
        const durationMs = nowMs() - startedAt
        const output = this.buffer.text()
        const ok = !timedOut && code === 0 && !errorMessage
        this.state = {
          status: ok ? 'passed' : 'failed',
          command,
          startedAt,
          finishedAt: nowMs(),
          exitCode: code,
          durationMs,
          error: errorMessage ?? (timedOut ? `烟测超时（${Math.round(timeoutMs / 1000)} 秒）` : null),
        }
        const result = { ok, exitCode: code, output, timedOut, durationMs, error: this.state.error }
        resolve(result)
        this.emitResult(result)
      }
      const timer = setTimeout(() => {
        timedOut = true
        killTree(child)
        setTimeout(() => finish(null, `烟测超时（${Math.round(timeoutMs / 1000)} 秒）`), 1500)
      }, timeoutMs)
      child.stdout?.on('data', chunk => this.buffer.append(chunk))
      child.stderr?.on('data', chunk => this.buffer.append(chunk))
      child.on('error', error => finish(null, `无法运行烟测命令：${error?.message ?? error}`))
      child.on('close', code => finish(code, null))
    })
    return this.promise
  }

  /** Abort a running smoke test. */
  stop() {
    if (!this.running) return
    killTree(this.child)
    this.abortController?.abort()
  }

  /** Last result, with a bounded output tail. */
  snapshot() {
    const tail = tailText(this.buffer.text(), SNAPSHOT_CHARS)
    return {
      status: this.state.status,
      command: this.state.command,
      startedAt: this.state.startedAt,
      finishedAt: this.state.finishedAt,
      exitCode: this.state.exitCode,
      durationMs: this.state.durationMs,
      output: tail.text,
      truncated: tail.truncated || this.buffer.truncated,
      error: this.state.error,
    }
  }

  /**
   * Log content for the browser.
   * @param {{ tail?: number }} [options]
   */
  log(options = {}) {
    const max = Number.isFinite(options.tail) ? Math.min(1000000, Math.max(1000, options.tail)) : LOG_CHARS
    const tail = tailText(this.buffer.text(), max)
    return {
      kind: 'smoke',
      text: tail.text,
      truncated: tail.truncated || this.buffer.truncated,
      size: this.buffer.total,
      offset: this.buffer.offset,
      nextOffset: this.buffer.offset,
      running: this.running,
      status: this.state.status,
      exitCode: this.state.exitCode,
    }
  }

  /** Persist a completed result through the plugin's callback. */
  emitResult(result) {
    try {
      this.onResult?.({
        ...this.state,
        output: tailText(result.output ?? '', SNAPSHOT_CHARS).text,
        truncated: this.buffer.truncated,
      })
    } catch (error) {
      this.logger?.warn?.(`[gitlab-flow] smoke result callback failed: ${error?.message ?? error}`)
    }
  }

  /** Release any running child process. */
  dispose() {
    this.stop()
  }
}

export { FlowError }
