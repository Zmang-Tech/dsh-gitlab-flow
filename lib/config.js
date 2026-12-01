/**
 * Configuration defaults and normalization for dsh-gitlab-flow.
 */
import { asBool, asInt, asList, asString, flowError, text } from './util.js'

/** Non-secret configuration persisted in the plugin state file. */
export const DEFAULT_CONFIG = Object.freeze({
  repoPath: '',
  targetBranch: 'main',
  sourceBranch: '',
  branchPrefix: 'dsh/flow',
  smokeCommand: '',
  smokeTimeoutMs: 300000,
  functionalStages: ['functional', 'test', 'tests', 'unit'],
  fullStages: ['full', 'integration', 'e2e', 'regression'],
  buildStage: 'build',
  buildJobName: '',
  autoMerge: true,
  autoPlayBuild: true,
  insecureTls: false,
  pollIntervalMs: 4000,
  ciTimeoutMs: 3600000,
  commitMessage: '',
})

/** Accepted numeric ranges. */
const LIMITS = {
  smokeTimeoutMs: [5000, 3600000],
  pollIntervalMs: [1000, 60000],
  ciTimeoutMs: [30000, 21600000],
}

/**
 * Normalize a partial configuration object.
 * @param {Record<string, unknown>} [input]
 * @returns {typeof DEFAULT_CONFIG}
 */
export function normalizeConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  return {
    repoPath: text(source.repoPath, DEFAULT_CONFIG.repoPath),
    targetBranch: text(source.targetBranch, DEFAULT_CONFIG.targetBranch) || DEFAULT_CONFIG.targetBranch,
    sourceBranch: text(source.sourceBranch, DEFAULT_CONFIG.sourceBranch),
    branchPrefix: text(source.branchPrefix, DEFAULT_CONFIG.branchPrefix).replace(/\/+$/, '') || DEFAULT_CONFIG.branchPrefix,
    smokeCommand: text(source.smokeCommand, DEFAULT_CONFIG.smokeCommand),
    smokeTimeoutMs: asInt(source.smokeTimeoutMs, DEFAULT_CONFIG.smokeTimeoutMs, ...LIMITS.smokeTimeoutMs),
    functionalStages: asList(source.functionalStages, DEFAULT_CONFIG.functionalStages),
    fullStages: asList(source.fullStages, DEFAULT_CONFIG.fullStages),
    buildStage: text(source.buildStage, DEFAULT_CONFIG.buildStage) || DEFAULT_CONFIG.buildStage,
    buildJobName: text(source.buildJobName, DEFAULT_CONFIG.buildJobName),
    autoMerge: asBool(source.autoMerge, DEFAULT_CONFIG.autoMerge),
    autoPlayBuild: asBool(source.autoPlayBuild, DEFAULT_CONFIG.autoPlayBuild),
    insecureTls: asBool(source.insecureTls, DEFAULT_CONFIG.insecureTls),
    pollIntervalMs: asInt(source.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs, ...LIMITS.pollIntervalMs),
    ciTimeoutMs: asInt(source.ciTimeoutMs, DEFAULT_CONFIG.ciTimeoutMs, ...LIMITS.ciTimeoutMs),
    commitMessage: text(source.commitMessage, DEFAULT_CONFIG.commitMessage),
  }
}

/**
 * Normalize a GitLab service root URL (may include a relative URL root).
 * @param {string} value
 * @returns {string}
 */
export function normalizeBaseUrl(value) {
  const raw = text(value)
  if (!raw) throw flowError('invalid-url', '请填写 GitLab 地址或仓库地址')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw flowError('invalid-url', 'GitLab 地址不是合法的 URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw flowError('invalid-url', 'GitLab 地址必须使用 http 或 https')
  }
  if (url.search || url.hash) throw flowError('invalid-url', 'GitLab 地址不能包含查询参数或锚点')
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname === '/' ? '' : pathname}`
}

/**
 * Derive the GitLab service root and project path from a repository URL.
 *
 * `repoUrl` accepts an HTTPS clone or web URL such as
 * `https://gitlab.example.com/group/sub/project.git`. `serviceUrl` and
 * `projectPath` may be supplied explicitly, which is required for GitLab
 * installations under a relative URL root when the repository URL alone is
 * ambiguous.
 *
 * @param {{ repoUrl?: string, serviceUrl?: string, projectPath?: string }} input
 * @returns {{ baseUrl: string, projectPath: string }}
 */
export function parseRepoLocation(input) {
  const repoUrl = text(input?.repoUrl)
  const explicitService = text(input?.serviceUrl)
  const explicitProject = text(input?.projectPath).replace(/^\/+|\/+$/g, '')

  let baseUrl = ''
  let projectPath = explicitProject

  if (repoUrl) {
    let url
    try {
      url = new URL(repoUrl)
    } catch {
      throw flowError('invalid-repo-url', '仓库地址不是合法的 URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw flowError('invalid-repo-url', '仓库地址必须使用 http 或 https')
    }
    const segments = url.pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .split('/')
      .filter(Boolean)
      .map(segment => {
        try {
          return decodeURIComponent(segment)
        } catch {
          return segment
        }
      })
    if (segments.length < 2) {
      throw flowError('invalid-repo-url', '仓库地址必须包含命名空间和项目名，例如 https://gitlab.example.com/group/project')
    }
    if (explicitService) {
      baseUrl = normalizeBaseUrl(explicitService)
      const serviceSegments = new URL(baseUrl).pathname.split('/').filter(Boolean)
      projectPath = explicitProject || segments.slice(serviceSegments.length).join('/')
      if (projectPath.split('/').filter(Boolean).length < 2) {
        projectPath = explicitProject || segments.join('/')
      }
    } else {
      baseUrl = normalizeBaseUrl(url.origin)
      projectPath = explicitProject || segments.join('/')
    }
  } else {
    if (!explicitService) throw flowError('missing-repo', '请填写 GitLab 仓库地址')
    baseUrl = normalizeBaseUrl(explicitService)
  }

  projectPath = projectPath.replace(/^\/+|\/+$/g, '')
  if (!projectPath || projectPath.split('/').filter(Boolean).length < 2) {
    throw flowError('invalid-project-path', '项目路径必须包含命名空间和项目名，例如 group/project')
  }
  return { baseUrl, projectPath }
}

/**
 * Validate configuration required to start the full workflow.
 * @param {typeof DEFAULT_CONFIG} config
 */
export function validateFlowConfig(config) {
  if (!config.repoPath) throw flowError('missing-repo-path', '请先在设置中填写本地 Git 仓库路径')
  if (!config.smokeCommand) throw flowError('missing-smoke-command', '请先在设置中填写本地烟测命令')
  if (!config.targetBranch) throw flowError('missing-target-branch', '请先填写目标分支')
}

/** Parse the login payload's non-secret fields into configuration. */
export function configFromLoginPayload(payload, current = DEFAULT_CONFIG) {
  const merged = { ...current }
  if (payload && typeof payload === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (key in payload) merged[key] = payload[key]
    }
  }
  return normalizeConfig(merged)
}

/** A redacted configuration summary safe for the browser. */
export function publicConfig(config) {
  return { ...config }
}

export { asString }
