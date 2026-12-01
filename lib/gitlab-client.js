/**
 * Minimal GitLab REST client for the Host plugin.
 *
 * Supports personal access tokens and username/password sign-in through the
 * GitLab web session (`_gitlab_session` cookie), which the REST API accepts.
 * Node builtins only; no fetch, so TLS verification can be relaxed for
 * self-managed installations with a private CA.
 */
import http from 'node:http'
import https from 'node:https'
import { FlowError, flowError, isRecord, text } from './util.js'

const DEFAULT_TIMEOUT_MS = 30000
const MAX_REDIRECTS = 5

/** Parse one Set-Cookie header into its first name/value pair. */
function parseCookie(header) {
  const first = String(header).split(';')[0]
  const index = first.indexOf('=')
  if (index <= 0) return null
  return { name: first.slice(0, index).trim(), value: first.slice(index + 1).trim() }
}

/** Find a Set-Cookie value by name in a response. */
function cookieFrom(headers, name) {
  const raw = headers?.['set-cookie']
  if (!raw) return null
  const list = Array.isArray(raw) ? raw : [raw]
  for (const header of list) {
    const cookie = parseCookie(header)
    if (cookie?.name === name) return cookie.value
  }
  return null
}

/** Convert a GitLab error body into a readable message. */
function gitlabMessage(body, fallback) {
  if (isRecord(body)) {
    const message = body.message ?? body.error ?? body.errors
    if (typeof message === 'string') return message
    if (Array.isArray(message)) return message.map(item => (isRecord(item) ? JSON.stringify(item) : String(item))).join('; ')
    if (isRecord(message)) return JSON.stringify(message)
  }
  if (typeof body === 'string' && body.trim()) return body.trim().slice(0, 500)
  return fallback
}

/** Extract the CSRF token from a GitLab sign-in page. */
export function extractCsrf(html) {
  const source = String(html ?? '')
  const meta = /<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i.exec(source)
  if (meta) return meta[1]
  const hidden = /<input[^>]+name=["']authenticity_token["'][^>]+value=["']([^"']+)["']/i.exec(source)
  if (hidden) return hidden[1]
  const reordered = /<input[^>]+value=["']([^"']+)["'][^>]+name=["']authenticity_token["']/i.exec(source)
  if (reordered) return reordered[1]
  return null
}

/**
 * Sign in with a username and password and return the session cookie.
 * @param {string} baseUrl normalized service root, possibly with a relative URL root
 * @param {string} username
 * @param {string} password
 * @param {{ insecureTls?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<{ cookie: string, user: Record<string, unknown> | null }>}
 */
export async function signInWithPassword(baseUrl, username, password, options = {}) {
  const transport = createTransport(baseUrl, options)
  const signInPath = `${transport.rootPath}/users/sign_in`
  let cookie = ''
  let html = ''
  let status = 0
  try {
    const page = await transport.request('GET', signInPath, { redirect: 'follow' })
    status = page.status
    html = page.text
    cookie = page.cookies?._gitlab_session ?? cookieFrom(page.headers, '_gitlab_session') ?? cookie
    if (status >= 400) throw flowError('sign-in-page-failed', `GitLab 登录页返回 HTTP ${status}`)
  } catch (error) {
    if (error instanceof FlowError) throw error
    throw flowError('sign-in-page-failed', `无法连接 GitLab 登录页：${error?.message ?? error}`)
  }
  const csrf = extractCsrf(html)
  if (!csrf) {
    throw flowError('sign-in-page-failed', 'GitLab 登录页缺少 CSRF 令牌，请确认地址是 GitLab 服务地址')
  }
  const form = new URLSearchParams()
  form.set('authenticity_token', csrf)
  form.set('user[login]', username)
  form.set('user[password]', password)
  form.set('user[remember_me]', '0')
  const body = form.toString()
  const response = await transport.request('POST', signInPath, {
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(body)),
      ...(cookie ? { cookie: `_gitlab_session=${cookie}` } : {}),
      referer: `${transport.origin}${signInPath}`,
    },
    body,
  })
  const nextCookie = response.cookies?._gitlab_session ?? cookieFrom(response.headers, '_gitlab_session')
  if (nextCookie) cookie = nextCookie
  const location = response.headers?.location ?? ''
  const failed = response.status >= 400
    || /Invalid Login or password|invalid_grant|You need to sign in/i.test(response.text)
    || /two[- ]factor|two_factor|verification code/i.test(response.text)
    || (response.status >= 300 && response.status < 400 && String(location).includes('/users/sign_in'))
  if (failed) {
    if (/two[- ]factor|two_factor|verification code/i.test(response.text)) {
      throw flowError('two-factor-required', '该 GitLab 账号启用了两步验证，请改用个人访问令牌（PAT）登录')
    }
    throw flowError('password-login-failed', '用户名或密码错误，或被 GitLab 拒绝；两步验证账号请使用个人访问令牌')
  }
  if (!cookie) {
    throw flowError('password-login-failed', 'GitLab 未返回登录会话，请改用个人访问令牌')
  }
  const transport2 = createTransport(baseUrl, options)
  let user = null
  try {
    const result = await transport2.request('GET', `${transport2.apiRoot}/user`, {
      headers: { cookie: `_gitlab_session=${cookie}` },
      redirect: 'follow',
    })
    if (result.status === 401 || result.status === 403) {
      throw flowError('password-login-failed', 'GitLab 登录会话无法访问 API；该实例可能禁止密码登录，请使用个人访问令牌')
    }
    if (result.status >= 400) {
      throw flowError('password-login-failed', `GitLab API 返回 HTTP ${result.status}`)
    }
    user = result.json
  } catch (error) {
    if (error instanceof FlowError) throw error
    throw flowError('password-login-failed', `GitLab 登录失败：${error?.message ?? error}`)
  }
  return { cookie, user: isRecord(user) ? user : null }
}

/** Build a transport bound to one GitLab base URL. */
function createTransport(baseUrl, options = {}) {
  const url = new URL(baseUrl)
  const agent = url.protocol === 'https:'
    ? new https.Agent({ rejectUnauthorized: options.insecureTls !== true })
    : undefined
  const rootPath = url.pathname.replace(/\/+$/, '')
  const origin = url.origin
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS

  /**
   * @param {string} method
   * @param {string} pathname absolute path below origin
   * @param {{ headers?: Record<string,string>, body?: string|Buffer, redirect?: 'follow'|'manual', signal?: AbortSignal }} [requestOptions]
   */
  async function request(method, pathname, requestOptions = {}) {
    let target = pathname.startsWith('http') ? new URL(pathname) : new URL(`${origin}${pathname}`)
    let headers = { ...(requestOptions.headers ?? {}) }
    let redirects = 0
    const cookies = {}
    for (;;) {
      const result = await rawRequest(method, target, headers, requestOptions.body, {
        agent,
        timeoutMs,
        signal: requestOptions.signal,
      })
      const setCookies = result.headers?.['set-cookie']
      for (const header of Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []) {
        const cookie = parseCookie(header)
        if (cookie) cookies[cookie.name] = cookie.value
      }
      headers = {}
      if (requestOptions.redirect !== 'manual'
        && result.status >= 300 && result.status < 400
        && result.headers.location
        && redirects < MAX_REDIRECTS) {
        redirects += 1
        target = new URL(result.headers.location, target)
        method = 'GET'
        requestOptions = { ...requestOptions, body: undefined }
        if (cookies._gitlab_session) headers = { cookie: `_gitlab_session=${cookies._gitlab_session}` }
        continue
      }
      const textBody = result.body.toString('utf8')
      let json = null
      const contentType = String(result.headers['content-type'] ?? '')
      if (contentType.includes('json') || textBody.trim().startsWith('{') || textBody.trim().startsWith('[')) {
        try {
          json = JSON.parse(textBody)
        } catch {
          json = null
        }
      }
      return { ...result, cookies, text: textBody, json }
    }
  }

  /**
   * Open a streamed GET, following redirects. Returns the final Node response.
   * @param {string} pathname absolute path below origin
   * @param {Record<string,string>} headers
   * @param {AbortSignal} [signal]
   */
  async function stream(pathname, headers, signal) {
    let target = pathname.startsWith('http') ? new URL(pathname) : new URL(`${origin}${pathname}`)
    let currentHeaders = { ...headers }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await rawStreamRequest('GET', target, currentHeaders, {
        agent,
        timeoutMs,
        signal,
      })
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        target = new URL(response.headers.location, target)
        currentHeaders = {}
        continue
      }
      return { status: response.statusCode ?? 0, headers: response.headers, stream: response }
    }
    throw flowError('artifact-download-failed', '制品下载重定向过多', { status: 502 })
  }

  return { origin, rootPath, apiRoot: `${rootPath}/api/v4`, request, stream, agent }
}

/** One raw streaming HTTP(S) request, following no redirects. */
function rawStreamRequest(method, target, headers, options) {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: options.agent,
      timeout: options.timeoutMs,
    }, response => resolve(response))
    request.on('timeout', () => request.destroy(new Error('GitLab request timed out')))
    request.on('error', reject)
    if (options.signal) {
      if (options.signal.aborted) {
        request.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted'))
      } else {
        options.signal.addEventListener('abort', () => {
          request.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted'))
        }, { once: true })
      }
    }
    request.end()
  })
}

/** One raw HTTP(S) request without redirect handling. */
function rawRequest(method, target, headers, body, options) {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: options.agent,
      timeout: options.timeoutMs,
    }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 32 * 1024 * 1024) {
          request.destroy(new Error('GitLab response too large'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        })
      })
      response.on('error', reject)
    })
    request.on('timeout', () => request.destroy(new Error('GitLab request timed out')))
    request.on('error', reject)
    if (options.signal) {
      if (options.signal.aborted) {
        request.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted'))
      } else {
        options.signal.addEventListener('abort', () => {
          request.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted'))
        }, { once: true })
      }
    }
    if (body !== undefined) request.write(body)
    request.end()
  })
}

/** High-level GitLab REST client. */
export class GitLabClient {
  /**
   * @param {{ baseUrl: string, insecureTls?: boolean, timeoutMs?: number, auth: { mode: 'token', token: string } | { mode: 'session', cookie: string } }} options
   */
  constructor(options) {
    this.baseUrl = text(options.baseUrl)
    this.auth = options.auth
    this.transport = createTransport(this.baseUrl, {
      insecureTls: options.insecureTls === true,
      timeoutMs: options.timeoutMs,
    })
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  }

  /** Authorization headers for the configured auth mode. */
  authHeaders() {
    if (this.auth?.mode === 'token' && this.auth.token) return { 'PRIVATE-TOKEN': this.auth.token }
    if (this.auth?.mode === 'session' && this.auth.cookie) return { cookie: `_gitlab_session=${this.auth.cookie}` }
    throw flowError('not-configured', '尚未登录 GitLab', { status: 401 })
  }

  /**
   * Call one REST endpoint.
   * @param {string} method
   * @param {string} pathname path below /api/v4
   * @param {{ query?: Record<string, unknown>, body?: unknown, signal?: AbortSignal, accept?: string, raw?: boolean }} [options]
   */
  async api(method, pathname, options = {}) {
    const url = new URL(`${this.transport.origin}${this.transport.apiRoot}${pathname}`)
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined || value === null || value === '') continue
        url.searchParams.set(key, String(value))
      }
    }
    let body
    const headers = { accept: options.accept ?? 'application/json', ...this.authHeaders() }
    if (options.body !== undefined) {
      body = JSON.stringify(options.body)
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(body))
    }
    let result
    try {
      result = await this.transport.request(method, `${url.pathname}${url.search}`, {
        headers,
        body,
        signal: options.signal,
        redirect: 'follow',
      })
    } catch (error) {
      if (error instanceof FlowError) throw error
      throw flowError('gitlab-unreachable', `无法连接 GitLab：${error?.message ?? error}`, { status: 502 })
    }
    if (result.status >= 200 && result.status < 300) {
      if (options.raw) return result
      if (result.json !== null) return result.json
      return result.text
    }
    const message = gitlabMessage(result.json ?? result.text, `GitLab API 返回 HTTP ${result.status}`)
    if (result.status === 401 || result.status === 403) {
      throw flowError('auth-failed', `GitLab 认证失败：${message}`, { status: 401 })
    }
    if (result.status === 404) {
      throw flowError('not-found', `GitLab 资源不存在：${message}`, { status: 404 })
    }
    if (result.status === 429) {
      throw flowError('rate-limited', `GitLab 请求过于频繁：${message}`, { status: 429 })
    }
    throw flowError('gitlab-error', message, { status: 502 })
  }

  /** Current authenticated user. */
  getUser() {
    return this.api('GET', '/user')
  }

  /** One project by full path. */
  getProject(projectPath) {
    return this.api('GET', `/projects/${encodeURIComponent(projectPath)}`)
  }

  /** Pipelines for a project, newest first. */
  listPipelines(projectId, options = {}) {
    return this.api('GET', `/projects/${projectId}/pipelines`, {
      query: {
        per_page: options.perPage ?? 12,
        order_by: 'id',
        sort: 'desc',
        ...(options.ref ? { ref: options.ref } : {}),
        ...(options.source ? { source: options.source } : {}),
      },
      signal: options.signal,
    })
  }

  /** One pipeline. */
  getPipeline(projectId, pipelineId) {
    return this.api('GET', `/projects/${projectId}/pipelines/${pipelineId}`)
  }

  /** All jobs of a pipeline, following pagination. */
  async getPipelineJobs(projectId, pipelineId, options = {}) {
    const jobs = []
    for (let page = 1; page <= 10; page += 1) {
      const batch = await this.api('GET', `/projects/${projectId}/pipelines/${pipelineId}/jobs`, {
        query: { per_page: 100, page, include_retried: false },
        signal: options.signal,
      })
      if (!Array.isArray(batch) || batch.length === 0) break
      jobs.push(...batch)
      if (batch.length < 100) break
    }
    return jobs
  }

  /** One job. */
  getJob(projectId, jobId) {
    return this.api('GET', `/projects/${projectId}/jobs/${jobId}`)
  }

  /** Job trace as text, optionally tail-limited. */
  async getJobTrace(projectId, jobId, options = {}) {
    const result = await this.api('GET', `/projects/${projectId}/jobs/${jobId}/trace`, {
      accept: 'text/plain',
      raw: true,
      signal: options.signal,
    })
    let body = result.body.toString('utf8')
    const tailBytes = Number.isFinite(options.tailBytes) ? options.tailBytes : 200000
    const truncated = Buffer.byteLength(body, 'utf8') > tailBytes
    if (truncated) body = Buffer.from(body, 'utf8').subarray(-tailBytes).toString('utf8')
    return { text: body, truncated, size: result.body.length }
  }

  /** Cancel, retry or play one job. */
  jobAction(projectId, jobId, operation) {
    const allowed = new Set(['cancel', 'retry', 'play'])
    if (!allowed.has(operation)) throw flowError('invalid-job-action', '不支持的 Job 操作')
    return this.api('POST', `/projects/${projectId}/jobs/${jobId}/${operation}`)
  }

  /** Retry failed jobs of a pipeline. */
  retryPipeline(projectId, pipelineId) {
    return this.api('POST', `/projects/${projectId}/pipelines/${pipelineId}/retry`)
  }

  /** Merge requests, optionally filtered. */
  listMergeRequests(projectId, options = {}) {
    return this.api('GET', `/projects/${projectId}/merge_requests`, {
      query: {
        state: options.state ?? 'opened',
        per_page: options.perPage ?? 20,
        order_by: 'updated_at',
        sort: 'desc',
        ...(options.sourceBranch ? { source_branch: options.sourceBranch } : {}),
        ...(options.targetBranch ? { target_branch: options.targetBranch } : {}),
      },
      signal: options.signal,
    })
  }

  /** One merge request. */
  getMergeRequest(projectId, iid) {
    return this.api('GET', `/projects/${projectId}/merge_requests/${iid}`)
  }

  /** Pipelines attached to a merge request. */
  getMergeRequestPipelines(projectId, iid) {
    return this.api('GET', `/projects/${projectId}/merge_requests/${iid}/pipelines`)
  }

  /** Create a merge request. */
  createMergeRequest(projectId, input) {
    return this.api('POST', `/projects/${projectId}/merge_requests`, {
      body: {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.description ?? '',
        remove_source_branch: input.removeSourceBranch !== false,
      },
    })
  }

  /** Merge a merge request at a pinned head sha when one is given. */
  mergeMergeRequest(projectId, iid, options = {}) {
    return this.api('PUT', `/projects/${projectId}/merge_requests/${iid}/merge`, {
      body: {
        ...(options.sha ? { sha: options.sha } : {}),
        should_remove_source_branch: options.removeSourceBranch !== false,
        merge_commit_message: options.message,
      },
    })
  }

  /** Streamed artifact archive (path empty) or one artifact file. */
  async openArtifact(projectId, jobId, artifactPath = '', options = {}) {
    const suffix = artifactPath
      ? `/artifacts/${artifactPath.split('/').map(encodeURIComponent).join('/')}`
      : '/artifacts'
    const pathname = `${this.transport.apiRoot}/projects/${projectId}/jobs/${jobId}${suffix}`
    const result = await this.transport.stream(pathname, { ...this.authHeaders(), accept: '*/*' }, options.signal)
    if (result.status < 200 || result.status >= 300) {
      const chunks = []
      let size = 0
      for await (const chunk of result.stream) {
        chunks.push(chunk)
        size += chunk.length
        if (size > 64 * 1024) break
      }
      result.stream.destroy()
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = null
      }
      throw flowError(
        'artifact-download-failed',
        gitlabMessage(parsed ?? raw, `下载制品失败（HTTP ${result.status}）`),
        { status: 502 },
      )
    }
    return {
      status: result.status,
      headers: result.headers,
      stream: result.stream,
    }
  }
}
