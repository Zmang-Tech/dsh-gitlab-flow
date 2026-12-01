/**
 * Browser-facing HTTP handlers for the four exact routes registered on the DSH
 * Connection Fetch channel. All errors are returned as the plugin's JSON error
 * envelope; only the artifact route streams binary data.
 */
import {
  contentDisposition,
  errorResponse,
  flowError,
  isRecord,
  okResponse,
  readJsonBody,
  text,
} from './util.js'

/**
 * @param {import('./workflow.js').WorkflowEngine} engine
 * @param {{ logger?: { warn: Function }, pickDirectory?: (signal?: AbortSignal) => Promise<string|null> }} [options]
 */
export function createHandlers(engine, options = {}) {
  const logger = options.logger
  const pickDirectory = options.pickDirectory

  /** Wrap one handler with error mapping. */
  function guarded(handler) {
    return async request => {
      try {
        return await handler(request)
      } catch (error) {
        if (!(error instanceof Error && error.name === 'FlowError')) {
          logger?.warn?.(`[gitlab-flow] route error: ${error?.stack ?? error}`)
        }
        return errorResponse(error)
      }
    }
  }

  /** GET /api/gitlab-flow/state */
  const state = guarded(async request => {
    const url = new URL(request.url)
    const refresh = url.searchParams.get('refresh') === '1'
    const snapshot = await engine.snapshot(refresh)
    return okResponse(snapshot)
  })

  /** POST /api/gitlab-flow/action */
  const action = guarded(async request => {
    const body = await readJsonBody(request, 512 * 1024)
    const name = text(body.action)
    const payload = isRecord(body.payload) ? body.payload : {}
    const result = await dispatch(name, payload, request.signal)
    return okResponse(result)
  })

  /** Dispatch one action. Returns `{ message, snapshot }`. */
  async function dispatch(name, payload, signal) {
    switch (name) {
      case 'login': {
        const snapshot = await engine.login(payload)
        return { message: '已连接 GitLab', snapshot }
      }
      case 'logout':
        return { message: '已退出 GitLab', snapshot: await engine.logout() }
      case 'test_connection': {
        const value = await engine.testConnection(payload)
        return { message: `连接成功：${value.project?.pathWithNamespace ?? ''}`, snapshot: await engine.snapshot(false), value }
      }
      case 'save_settings': {
        const snapshot = await engine.saveSettings(payload)
        return { message: '流程设置已保存', snapshot }
      }
      case 'reveal_credentials': {
        const credentials = await engine.revealCredentials()
        return { credentials: credentials, message: '已读取已保存凭据' }
      }
      case 'refresh':
        return { message: '已刷新', snapshot: await engine.snapshot(true) }
      case 'pick_workspace': {
        let workspace = null
        if (text(payload.path)) {
          workspace = await engine.saveWorkspace(text(payload.path))
        } else {
          if (typeof pickDirectory !== 'function') {
            throw flowError('picker-unavailable', '当前环境不支持系统目录选择，请手动填写本地工作目录')
          }
          const picked = await pickDirectory(signal)
          if (!picked) return { message: '已取消选择', snapshot: await engine.snapshot(false) }
          workspace = await engine.saveWorkspace(picked)
        }
        return {
          message: workspace?.repoUrl ? '已识别仓库地址' : '已选择工作目录，但没有找到可用的 origin 远程',
          workspace,
          snapshot: await engine.snapshot(true),
        }
      }
      case 'inspect_workspace': {
        if (!text(payload.path)) throw flowError('missing-repo-path', '请填写本地工作目录')
        const workspace = await engine.inspectWorkspace(text(payload.path))
        return {
          message: workspace?.repoUrl ? '已识别仓库地址' : '目录不是带 origin 的 Git 仓库',
          workspace,
          snapshot: await engine.snapshot(true),
        }
      }
      case 'refresh_workspace': {
        const workspace = await engine.getWorkspaceInfo(true)
        return { message: workspace ? '已读取工作区' : '还没有选择工作目录', workspace, snapshot: await engine.snapshot(false) }
      }
      case 'switch_branch': {
        const result = await engine.switchWorkspaceBranch(text(payload.branch))
        return {
          message: `已切换到分支 ${result.branch}`,
          branch: result.branch,
          workspace: result.workspace,
          snapshot: await engine.snapshot(true),
        }
      }
      case 'select_pipeline': {
        const snapshot = await engine.selectPipeline(payload.pipelineId)
        return { message: '已切换流水线', snapshot }
      }
      case 'start_flow': {
        const snapshot = await engine.startFlow()
        return { message: '全流程已启动', snapshot }
      }
      case 'continue_flow': {
        const snapshot = await engine.continueFlow()
        return { message: '已继续修复并重试', snapshot }
      }
      case 'abort_flow': {
        const snapshot = await engine.abortFlow()
        return { message: '已请求中止流程', snapshot }
      }
      case 'run_smoke': {
        const snapshot = await engine.runSmokeOnly()
        return { message: '本地烟测已启动', snapshot }
      }
      case 'job_action': {
        const operation = text(payload.operation)
        if (!['cancel', 'retry', 'play'].includes(operation)) throw flowError('invalid-job-action', '不支持的 Job 操作')
        const result = await engine.jobAction(payload.jobId, operation)
        const snapshot = await engine.snapshot(true)
        return { message: result.message, snapshot, value: result }
      }
      case 'retry_pipeline': {
        const result = await engine.retryPipeline(payload.pipelineId)
        return { message: result.message, snapshot: await engine.snapshot(true) }
      }
      case 'merge_mr': {
        const iid = Number(payload.iid ?? engine.publicWorkflow()?.mrIid)
        if (!Number.isFinite(iid) || iid <= 0) throw flowError('invalid-mr', '合并请求 IID 无效')
        await engine.mergeMergeRequest(iid, text(payload.sha), { requireBuild: true })
        return { message: `已请求合并 !${iid}`, snapshot: await engine.snapshot(true) }
      }
      case 'artifact_info': {
        const job = await engine.artifactInfo(payload.jobId)
        return { message: '已读取构建产物信息', snapshot: await engine.snapshot(false), value: job }
      }
      default:
        throw flowError('unknown-action', `未知操作：${name || '(空)'}`)
    }
  }

  /** GET /api/gitlab-flow/log */
  const log = guarded(async request => {
    const url = new URL(request.url)
    const kind = url.searchParams.get('kind') ?? 'job'
    if (kind === 'smoke') {
      return okResponse(engine.smoke.log({ tail: Number(url.searchParams.get('tail')) || undefined }))
    }
    const jobId = Number(url.searchParams.get('jobId'))
    if (!Number.isFinite(jobId) || jobId <= 0) throw flowError('invalid-job', 'Job ID 无效')
    const tailBytes = Math.min(1000000, Math.max(1000, Number(url.searchParams.get('tailBytes')) || 200000))
    const trace = await engine.getJobLog(jobId, { tailBytes })
    return okResponse(trace)
  })

  /** GET /api/gitlab-flow/artifact — streams the archive or one file. */
  const artifact = guarded(async request => {
    const url = new URL(request.url)
    const jobId = Number(url.searchParams.get('jobId'))
    if (!Number.isFinite(jobId) || jobId <= 0) throw flowError('invalid-job', 'Job ID 无效')
    const artifactPath = url.searchParams.get('path') ?? ''
    const upstream = await engine.openArtifact({ jobId, artifactPath })
    const headers = new Headers()
    const contentType = upstream.headers?.['content-type']
    headers.set('content-type', typeof contentType === 'string' ? contentType : 'application/octet-stream')
    const length = upstream.headers?.['content-length']
    if (typeof length === 'string' && /^\d+$/.test(length)) headers.set('content-length', length)
    const upstreamDisposition = upstream.headers?.['content-disposition']
    const filename = artifactPath ? artifactPath.split('/').pop() : `job-${jobId}-artifacts.zip`
    headers.set(
      'content-disposition',
      typeof upstreamDisposition === 'string' && /^[\x20-\x7e]+$/.test(upstreamDisposition)
        ? upstreamDisposition
        : contentDisposition(filename),
    )
    headers.set('cache-control', 'no-store')
    const nodeStream = upstream.stream
    const body = new ReadableStream({
      start(controller) {
        nodeStream.on('data', chunk => {
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            nodeStream.destroy()
          }
        })
        nodeStream.on('end', () => {
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
        nodeStream.on('error', error => {
          try {
            controller.error(error)
          } catch {
            // already closed
          }
        })
      },
      cancel() {
        nodeStream.destroy()
      },
    })
    return new Response(body, { status: 200, headers })
  })

  return { state, action, log, artifact }
}
