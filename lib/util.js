/**
 * Shared helpers for the dsh-gitlab-flow Host plugin.
 * Plain ESM, Node builtins only.
 */

/** Error carrying a stable machine code and an optional HTTP-ish status. */
export class FlowError extends Error {
  /**
   * @param {string} code stable error code returned to the browser
   * @param {string} message user-facing message (Chinese)
   * @param {{ status?: number, fixable?: boolean, detail?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'FlowError'
    this.code = code
    this.status = options.status ?? 400
    this.fixable = options.fixable === true
    this.detail = options.detail
  }
}

/**
 * Create a FlowError.
 * @param {string} code
 * @param {string} message
 * @param {object} [options]
 * @returns {FlowError}
 */
export function flowError(code, message, options) {
  return new FlowError(code, message, options)
}

/** Narrow an unknown value to a plain record. */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a trimmed string or the fallback. */
export function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

/** Trimmed string, but never undefined. */
export function text(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/** Coerce to a boolean using common string spellings. */
export function asBool(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (['true', '1', 'yes', 'on'].includes(value.toLowerCase())) return true
    if (['false', '0', 'no', 'off'].includes(value.toLowerCase())) return false
  }
  if (typeof value === 'number') return value !== 0
  return fallback
}

/** Coerce to a finite integer within bounds. */
export function asInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(number)) return fallback
  const rounded = Math.trunc(number)
  if (min !== undefined && rounded < min) return min
  if (max !== undefined && rounded > max) return max
  return rounded
}

/** Parse a comma/whitespace-separated stage list. */
export function asList(value, fallback) {
  if (Array.isArray(value)) {
    const list = value.map(item => text(item)).filter(Boolean)
    return list.length > 0 ? list : [...fallback]
  }
  if (typeof value === 'string') {
    const list = value.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean)
    return list.length > 0 ? list : [...fallback]
  }
  return [...fallback]
}

/** Current time in milliseconds. */
export function nowMs() {
  return Date.now()
}

/** ISO timestamp for snapshots. */
export function nowIso() {
  return new Date().toISOString()
}

/** Keep only the tail of a string. */
export function tailText(value, maxChars) {
  const source = typeof value === 'string' ? value : String(value ?? '')
  if (source.length <= maxChars) return { text: source, truncated: false }
  return { text: source.slice(source.length - maxChars), truncated: true }
}

/** Byte length of a UTF-8 string. */
export function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

/** Remove ANSI/VT escape sequences (Host-side artifacts keep them only in logs). */
export function stripAnsi(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
}

/** Format an unknown error for logs. */
export function errorText(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/** Cancellable sleep. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Abort-aware fetch of a JSON body with a hard byte cap. */
export async function readJsonBody(request, maxBytes = 1024 * 1024) {
  const length = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > maxBytes) {
    throw flowError('body-too-large', '请求内容过大', { status: 413 })
  }
  const raw = await request.text()
  if (byteLength(raw) > maxBytes) throw flowError('body-too-large', '请求内容过大', { status: 413 })
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (!isRecord(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw flowError('bad-json', '请求不是合法的 JSON 对象', { status: 400 })
  }
}

/** Build a JSON Response shaped like the plugin contract. */
export function okResponse(value, status = 200) {
  return Response.json({ ok: true, value }, { status })
}

/** Build a JSON failure Response shaped like the plugin contract. */
export function errorResponse(error, status) {
  const code = error instanceof FlowError ? error.code : 'internal-error'
  const message = error instanceof Error ? error.message : String(error)
  const httpStatus = status ?? (error instanceof FlowError ? error.status : 500)
  return Response.json({ ok: false, error: { code, message } }, { status: httpStatus })
}

/** A stable short id for a workflow run. */
export function makeRunId() {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** Escape a filename for Content-Disposition. */
export function contentDisposition(filename, fallback = 'artifact.bin') {
  const name = filename && filename.trim() ? filename.trim() : fallback
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** Remove secrets from a URL before logging. */
export function redactUrl(value) {
  try {
    const url = new URL(value)
    if (url.username) url.username = '***'
    if (url.password) url.password = '***'
    return url.toString()
  } catch {
    return String(value ?? '')
  }
}

/** Human-readable relative-or-absolute path for diagnostics. */
export function displayPath(value) {
  const string = String(value ?? '')
  const home = process.env.DSH_HOME || ''
  if (home && string.startsWith(home)) return `$DSH_HOME${string.slice(home.length)}`
  return string
}
