/**
 * Agent-facing `gitlab_flow` tool. One operation family, implemented on top of
 * the same WorkflowEngine the browser board uses.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pipeline as streamPipeline } from 'node:stream/promises'
import { contentDisposition, flowError, isRecord, text } from './util.js'

const ACTIONS = [
  'status',
  'start_flow',
  'continue_flow',
  'abort_flow',
  'run_smoke',
  'job_action',
  'retry_pipeline',
  'merge_mr',
  'get_job_log',
  'list_artifacts',
  'download_artifact',
  'refresh',
  'save_settings',
]

const CONFIG_FIELDS = [
  'repoPath', 'targetBranch', 'sourceBranch', 'branchPrefix', 'smokeCommand', 'smokeTimeoutMs',
  'functionalStages', 'fullStages', 'buildStage', 'buildJobName', 'autoMerge', 'autoPlayBuild',
  'insecureTls', 'pollIntervalMs', 'ciTimeoutMs', 'commitMessage',
]

/** Compact pipeline projection for tool results. */
function pipelineView(pipeline) {
  if (!pipeline) return null
  return {
    id: pipeline.id,
    status: pipeline.status,
    ref: pipeline.ref,
    sha: pipeline.sha,
    webUrl: pipeline.webUrl,
    stages: (pipeline.stages ?? []).map(stage => ({
      name: stage.name,
      status: stage.status,
      jobs: stage.jobs.map(job => ({ id: job.id, name: job.name, status: job.status, webUrl: job.webUrl, artifacts: job.artifacts?.length ?? 0 })),
    })),
    stats: pipeline.stats,
  }
}

/** Compact snapshot for the model; full snapshot is too large for a tool result. */
function summarize(snapshot) {
  return {
    connection: snapshot.connection
      ? {
          project: snapshot.connection.projectPath,
          username: snapshot.connection.username,
          authMode: snapshot.connection.authMode,
          webUrl: snapshot.connection.webUrl,
        }
      : null,
    workflow: {
      state: snapshot.workflow.state,
      stage: snapshot.workflow.stage,
      message: snapshot.workflow.message,
      awaitingFix: snapshot.workflow.awaitingFix,
      branch: snapshot.workflow.branch,
      commitSha: snapshot.workflow.commitSha,
      mrIid: snapshot.workflow.mrIid,
      pipelineId: snapshot.workflow.pipelineId,
      stages: snapshot.workflow.stages.map(stage => ({ id: stage.id, status: stage.status, detail: stage.detail })),
      events: snapshot.workflow.events.slice(-8),
    },
    pipeline: pipelineView(snapshot.pipeline),
    mr: snapshot.mr
      ? {
          iid: snapshot.mr.iid,
          title: snapshot.mr.title,
          state: snapshot.mr.state,
          mergeStatus: snapshot.mr.detailedMergeStatus,
          hasConflicts: snapshot.mr.hasConflicts,
          webUrl: snapshot.mr.webUrl,
          branch: `${snapshot.mr.sourceBranch} -> ${snapshot.mr.targetBranch}`,
          sha: snapshot.mr.sha,
        }
      : null,
    smoke: snapshot.smoke,
    artifacts: snapshot.artifacts.slice(0, 40),
    diagnostics: snapshot.diagnostics,
  }
}

/** Read a JSON configuration subset from arbitrary arguments. */
function settingsFrom(args) {
  const config = {}
  for (const field of CONFIG_FIELDS) {
    if (args[field] !== undefined) config[field] = args[field]
  }
  return config
}

/**
 * Build the tool definition. The DSH tools service accepts a plain definition;
 * this package avoids importing first-party packages so it stays link-installable.
 * @param {import('./workflow.js').WorkflowEngine} engine
 */
export function createToolDefinition(engine) {
  return {
    name: 'gitlab_flow',
    description:
      'Drive the user\'s GitLab delivery pipeline: local sandbox smoke test -> commit/push -> merge request -> '
      + 'CI functional/full tests -> build artifact -> automatic merge. Use action=status to read the workflow, '
      + 'pipeline jobs and logs. When state is awaiting-fix, inspect the failing job log (get_job_log) or the smoke '
      + 'output, fix the code in the local checkout, then call action=continue_flow; the plugin commits, pushes and '
      + 'waits for the new CI run itself. Never fabricate CI results: read them with status/get_job_log. '
      + 'Credentials and login are user-only and cannot be changed through this tool. Actions: '
      + ACTIONS.join(', ') + '.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'Operation to perform.',
        },
        job_id: { type: 'number', description: 'GitLab job id for job_action/get_job_log/download_artifact.' },
        operation: {
          type: 'string',
          enum: ['cancel', 'retry', 'play'],
          description: 'Job operation for job_action.',
        },
        pipeline_id: { type: 'number', description: 'Pipeline id for retry_pipeline.' },
        iid: { type: 'number', description: 'Merge request iid for merge_mr.' },
        sha: { type: 'string', description: 'Head sha to pin for merge_mr (optional).' },
        tail_lines: { type: 'number', description: 'Return only the last N lines of a job log (default 400).' },
        artifact_path: { type: 'string', description: 'One artifact path; empty means the whole archive.' },
        dest_path: { type: 'string', description: 'Destination file for download_artifact (absolute, or relative to the checkout).' },
        repoPath: { type: 'string', description: 'Local Git checkout path for save_settings.' },
        targetBranch: { type: 'string', description: 'Target branch for save_settings (default main).' },
        sourceBranch: { type: 'string', description: 'Optional fixed source branch for save_settings.' },
        branchPrefix: { type: 'string', description: 'Prefix for an auto-generated source branch.' },
        smokeCommand: { type: 'string', description: 'Local smoke-test command for save_settings.' },
        smokeTimeoutMs: { type: 'number', description: 'Smoke-test timeout in milliseconds.' },
        functionalStages: { type: 'string', description: 'Comma-separated functional test stage names.' },
        fullStages: { type: 'string', description: 'Comma-separated full test stage names.' },
        buildStage: { type: 'string', description: 'Build stage name.' },
        buildJobName: { type: 'string', description: 'Optional build job name; empty picks the first successful job.' },
        autoMerge: { type: 'boolean', description: 'Merge automatically after the build succeeds.' },
        autoPlayBuild: { type: 'boolean', description: 'Play manual test/build jobs automatically.' },
        insecureTls: { type: 'boolean', description: 'Skip TLS certificate verification for a private CA.' },
        pollIntervalMs: { type: 'number', description: 'CI polling interval in milliseconds.' },
        ciTimeoutMs: { type: 'number', description: 'Maximum CI wait in milliseconds.' },
        commitMessage: { type: 'string', description: 'Optional commit message/title.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args, exec) {
      const action = text(args?.action)
      try {
        const snapshot = await engine.snapshot(false)
        switch (action) {
          case 'status':
            return { ok: true, action, ...summarize(snapshot) }
          case 'refresh':
            return { ok: true, action, ...summarize(await engine.snapshot(true)) }
          case 'start_flow': {
            const next = await engine.startFlow()
            return { ok: true, action, message: '全流程已启动', workflow: next.workflow, smoke: next.smoke }
          }
          case 'continue_flow': {
            const next = await engine.continueFlow()
            return { ok: true, action, message: '已继续修复并重试', workflow: next.workflow, smoke: next.smoke }
          }
          case 'abort_flow': {
            const next = await engine.abortFlow()
            return { ok: true, action, message: '已请求中止流程', workflow: next.workflow }
          }
          case 'run_smoke': {
            const next = await engine.runSmokeOnly()
            return { ok: true, action, message: '本地烟测已启动', smoke: next.smoke }
          }
          case 'job_action': {
            const result = await engine.jobAction(args.job_id, text(args.operation))
            return { ok: true, action, message: result.message, workflow: (await engine.snapshot(true)).workflow }
          }
          case 'retry_pipeline': {
            const result = await engine.retryPipeline(args.pipeline_id)
            return { ok: true, action, message: result.message }
          }
          case 'merge_mr': {
            const iid = Number(args.iid ?? snapshot.workflow.mrIid)
            if (!Number.isFinite(iid) || iid <= 0) throw flowError('invalid-mr', '合并请求 IID 无效')
            await engine.mergeMergeRequest(iid, text(args.sha), { requireBuild: true })
            return { ok: true, action, message: `已请求合并 !${iid}`, mr: (await engine.snapshot(true)).mr }
          }
          case 'get_job_log': {
            const jobId = Number(args.job_id)
            if (!Number.isFinite(jobId) || jobId <= 0) throw flowError('invalid-job', 'Job ID 无效')
            const trace = await engine.getJobLog(jobId, { tailBytes: 400000 })
            const lines = trace.text.split(/\r?\n/)
            const tailLines = Math.min(4000, Math.max(1, Number(args.tail_lines) || 400))
            const tail = lines.slice(-tailLines).join('\n')
            return { ok: true, action, jobId, status: null, text: tail, truncated: trace.truncated || lines.length > tailLines, totalLines: lines.length }
          }
          case 'list_artifacts': {
            const next = await engine.snapshot(true)
            return { ok: true, action, artifacts: next.artifacts, pipeline: pipelineView(next.pipeline) }
          }
          case 'download_artifact': {
            const jobId = Number(args.job_id)
            if (!Number.isFinite(jobId) || jobId <= 0) throw flowError('invalid-job', 'Job ID 无效')
            const artifactPath = text(args.artifact_path)
            const result = await engine.openArtifact({ jobId, artifactPath })
            const filename = artifactPath ? artifactPath.split('/').pop() : `job-${jobId}-artifacts.zip`
            const config = engine.getConfig()
            const destination = text(args.dest_path)
              ? path.resolve(config.repoPath || process.cwd(), text(args.dest_path))
              : path.join(config.repoPath || process.cwd(), 'artifacts', filename)
            await fs.promises.mkdir(path.dirname(destination), { recursive: true })
            await streamPipeline(result.stream, fs.createWriteStream(destination))
            const stat = await fs.promises.stat(destination)
            return {
              ok: true,
              action,
              jobId,
              path: destination,
              size: stat.size,
              message: `制品已保存：${path.basename(destination)}`,
            }
          }
          case 'save_settings': {
            const config = settingsFrom(args)
            const next = await engine.saveSettings(config)
            return { ok: true, action, message: '设置已保存', config: next.config }
          }
          default:
            throw flowError('unknown-action', `未知操作：${action || '(空)'}`)
        }
      } catch (error) {
        return {
          ok: false,
          action,
          error: {
            code: error?.code ?? 'tool-failed',
            message: error instanceof Error ? error.message : String(error),
          },
        }
      }
    },
  }
}

export { ACTIONS, contentDisposition, isRecord }
