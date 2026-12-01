/**
 * dsh-gitlab-flow — Host half.
 *
 * Registers four authenticated Fetch routes under /api/gitlab-flow for the
 * browser board, plus the model-facing `gitlab_flow` tool. The Client half is
 * `client.js` in the same package.
 */
import os from 'node:os'
import path from 'node:path'
import { createHandlers } from './lib/routes.js'
import { SmokeRunner } from './lib/smoke.js'
import { StateStore } from './lib/state-store.js'
import { createToolDefinition } from './lib/tool.js'
import { errorText, flowError } from './lib/util.js'
import { WorkflowEngine } from './lib/workflow.js'

/** Plugin row name. */
export const name = 'gitlab-flow'

/** Host services this plugin needs. */
export const inject = ['connection', 'tools']

/** Credential record address owned by this plugin. */
const CREDENTIAL_KEY = 'dsh-gitlab-flow/gitlab'

/** Resolve the plugin data directory under the DSH home. */
function resolveDataDirectory(ctx) {
  try {
    const homePath = ctx.get('dshHomePath')
    if (typeof homePath === 'function') return homePath('gitlab-flow')
  } catch {
    // fall through
  }
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'gitlab-flow')
}

/** Strip values JSON cannot represent (undefined, functions, symbols, NaN). */
function jsonSafeRecord(value) {
  const text = JSON.stringify(value)
  if (typeof text !== 'string') throw new Error('凭据内容不是可序列化的 JSON 对象')
  return JSON.parse(text)
}

/** Credential adapter over ctx.credentials with an in-memory fallback. */
function createCredentialAdapter(ctx, logger) {
  let memory = null
  const service = () => {
    try {
      return ctx.get('credentials') ?? null
    } catch {
      return null
    }
  }
  const requireService = () => {
    const credentials = service()
    if (!credentials) throw new Error('当前 profile 未提供凭据存储服务，无法持久化 GitLab 登录信息')
    return credentials
  }
  return {
    async read() {
      const credentials = service()
      if (!credentials) return memory
      try {
        const record = await credentials.readRecord(CREDENTIAL_KEY)
        if (!record) return memory
        if (record.kind === 'grant' && record.payload && typeof record.payload === 'object') return record.payload
        return null
      } catch (error) {
        logger.warn(`[gitlab-flow] read credentials failed: ${errorText(error)}`)
        return memory
      }
    },
    async write(payload) {
      const credentials = requireService()
      // The credential store validates that a grant payload is lossless JSON.
      // Optional token/password/cookie fields are often `undefined`, which is
      // not a JSON value, so normalize the record before writing it.
      const clean = jsonSafeRecord(payload)
      await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload: clean }))
      memory = clean
    },
    async clear() {
      memory = null
      const credentials = service()
      if (!credentials) return
      try {
        await credentials.deleteRecord(CREDENTIAL_KEY)
      } catch (error) {
        logger.warn(`[gitlab-flow] clear credentials failed: ${errorText(error)}`)
      }
    },
  }
}

/**
 * Register the Host half. The state file is loaded before the engine is built so
 * a previous awaiting-fix run survives a plugin restart.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export async function apply(ctx, config) {
  const logger = {
    info: typeof ctx.logger?.info === 'function' ? ctx.logger.info.bind(ctx.logger) : () => {},
    warn: typeof ctx.logger?.warn === 'function' ? ctx.logger.warn.bind(ctx.logger) : () => {},
    error: typeof ctx.logger?.error === 'function' ? ctx.logger.error.bind(ctx.logger) : () => {},
  }
  const dataDirectory = resolveDataDirectory(ctx)
  const store = new StateStore(dataDirectory, { logger })
  try {
    await store.load()
  } catch (error) {
    logger.warn(`[gitlab-flow] state load failed, starting empty: ${errorText(error)}`)
  }

  const credentials = createCredentialAdapter(ctx, logger)
  const smoke = new SmokeRunner({
    logger,
    onResult(result) {
      store.data.smoke = {
        status: result.status,
        command: result.command,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: result.output ?? '',
        truncated: result.truncated === true,
      }
      void store.flush()
    },
  })
  const engine = new WorkflowEngine({ logger, store, credentials, smoke })

  /** Open the Host's native OS directory chooser when the profile provides one. */
  const pickDirectory = async signal => {
    let service
    try {
      service = ctx.get('directoryPicker')
    } catch {
      service = null
    }
    if (!service || typeof service.capability !== 'function') {
      throw flowError('picker-unavailable', '当前 profile 未提供目录选择服务，请手动填写本地工作目录')
    }
    const capability = service.capability()
    if (capability?.kind !== 'native') {
      throw flowError('picker-unavailable', '当前 profile 使用应用内目录浏览，插件内暂不支持；请手动填写本地工作目录')
    }
    return capability.pick(signal)
  }

  // Route registration is part of the plugin's lifetime; the exact paths are a
  // composition-level contract, so a duplicate throws and is logged here.
  ctx.effect(() => {
    const disposers = []
    const handlers = createHandlers(engine, { logger, pickDirectory })
    const routes = [
      { path: '/api/gitlab-flow/state', methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch: handlers.state },
      { path: '/api/gitlab-flow/action', methods: ['POST'], requestBody: 'buffered', fetch: handlers.action },
      { path: '/api/gitlab-flow/log', methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch: handlers.log },
      { path: '/api/gitlab-flow/artifact', methods: ['GET', 'HEAD'], requestBody: 'buffered', fetch: handlers.artifact },
    ]
    for (const route of routes) {
      try {
        disposers.push(ctx.connection.fetch.register(route))
      } catch (error) {
        logger.warn(`[gitlab-flow] cannot register ${route.path}: ${errorText(error)}`)
      }
    }
    logger.info(`[gitlab-flow] ${disposers.length} routes registered in ${dataDirectory}`)
    return () => {
      for (const dispose of disposers) {
        try {
          Promise.resolve(dispose()).catch(() => {})
        } catch {
          // ignore
        }
      }
    }
  }, 'gitlab-flow: fetch routes')

  ctx.effect(() => () => {
    engine.dispose()
    void store.flush()
  }, 'gitlab-flow: engine disposal')

  try {
    const tool = createToolDefinition(engine)
    ctx.tools.register(tool)
    logger.info('[gitlab-flow] gitlab_flow tool registered')
  } catch (error) {
    logger.warn(`[gitlab-flow] cannot register gitlab_flow tool: ${errorText(error)}`)
  }

  logger.info(`[gitlab-flow] host ready (state: ${store.file})`)
}
