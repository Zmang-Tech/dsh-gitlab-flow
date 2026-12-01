/**
 * Git operations for the local checkout: status, branch preparation, commit
 * and authenticated HTTPS push. Credentials never appear on a command line.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FlowError, flowError, text } from './util.js'

const GIT_TIMEOUT_MS = 120000
const MAX_OUTPUT = 2 * 1024 * 1024

/**
 * Run one git command.
 * @param {string} repoPath
 * @param {string[]} args
 * @param {{ env?: Record<string,string>, timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runGit(repoPath, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: repoPath,
      shell: false,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let size = 0
    const collect = (target, chunk) => {
      size += chunk.length
      if (size <= MAX_OUTPUT) target.push(chunk)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, options.timeoutMs ?? GIT_TIMEOUT_MS)
    child.stdout.on('data', chunk => collect(stdout, chunk))
    child.stderr.on('data', chunk => collect(stderr, chunk))
    child.on('error', error => {
      clearTimeout(timer)
      reject(flowError('git-unavailable', `无法运行 git：${error?.message ?? error}`, { status: 500 }))
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

/** Run git and throw a FlowError on a non-zero exit. */
async function git(repoPath, args, options) {
  const result = await runGit(repoPath, args, options)
  if (result.code !== 0) {
    const message = (result.stderr || result.stdout).trim().slice(0, 1500)
    throw flowError('git-command-failed', `git ${args[0]} 失败：${message || `退出码 ${result.code}`}`, {
      detail: { args: [args[0]], code: result.code },
    })
  }
  return result
}

/** Resolve the repository root, rejecting paths outside a Git checkout. */
export async function resolveRepo(repoPath) {
  const directory = text(repoPath)
  if (!directory) throw flowError('missing-repo-path', '请先在设置中填写本地 Git 仓库路径')
  let stat
  try {
    stat = await fs.promises.stat(directory)
  } catch {
    throw flowError('repo-not-found', `本地仓库路径不存在：${directory}`)
  }
  if (!stat.isDirectory()) throw flowError('repo-not-directory', `本地仓库路径不是目录：${directory}`)
  const result = await runGit(directory, ['rev-parse', '--show-toplevel'])
  if (result.code !== 0) {
    throw flowError('not-a-git-repo', `目录不是 Git 仓库：${directory}`)
  }
  return result.stdout.trim() || directory
}

/** Escape a branch name into the safe subset Git accepts. */
export function safeBranchName(value) {
  return text(value)
    .replace(/[^\w./-]+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[/.-]+|[/.]+$/g, '')
    .slice(0, 120)
}

/** Working tree status summary. */
export async function getStatus(repoPath) {
  const root = await resolveRepo(repoPath)
  const branchResult = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : 'HEAD'
  const headResult = await runGit(root, ['rev-parse', 'HEAD'])
  const headSha = headResult.code === 0 ? headResult.stdout.trim() : null
  const statusResult = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'])
  const entries = statusResult.stdout.split('\0').filter(Boolean)
  const changes = []
  for (const entry of entries) {
    if (entry.length < 4) continue
    const code = entry.slice(0, 2)
    const file = entry.slice(3)
    // Rename entries are followed by their original path in the next slot.
    changes.push({ status: code.trim() || code, path: file })
  }
  const remoteResult = await runGit(root, ['remote', 'get-url', 'origin'])
  const remoteUrl = remoteResult.code === 0 ? remoteResult.stdout.trim() : ''
  const upstreamResult = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  const upstream = upstreamResult.code === 0 ? upstreamResult.stdout.trim() : ''
  return {
    root,
    branch,
    headSha,
    changes,
    changeCount: changes.length,
    remoteUrl,
    upstream,
  }
}

/**
 * Decide and check out the working branch.
 * @param {string} root
 * @param {{ targetBranch: string, sourceBranch: string, branchPrefix: string }} config
 * @returns {Promise<{ branch: string, created: boolean }>}
 */
export async function prepareBranch(root, config) {
  const target = safeBranchName(config.targetBranch) || 'main'
  const current = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const currentName = current.code === 0 ? current.stdout.trim() : ''
  let branch = safeBranchName(config.sourceBranch)
  if (!branch) {
    if (currentName && currentName !== target && currentName !== 'HEAD') {
      branch = currentName
    } else {
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
      branch = safeBranchName(`${config.branchPrefix || 'dsh/flow'}/${stamp}`)
    }
  }
  if (!branch) throw flowError('invalid-branch', '无法生成合法的分支名')
  if (branch === target) {
    throw flowError('invalid-branch', `源分支不能与目标分支相同（${target}）`)
  }
  if (currentName === branch) return { branch, created: false }
  const checkout = await runGit(root, ['checkout', branch])
  if (checkout.code === 0) return { branch, created: false }
  const create = await runGit(root, ['checkout', '-b', branch])
  if (create.code !== 0) {
    const message = (create.stderr || create.stdout).trim()
    throw flowError('branch-checkout-failed', `无法切换到分支 ${branch}：${message}`)
  }
  return { branch, created: true }
}

/** Commit every pending change. Returns the commit sha and whether one was created. */
export async function commitAll(root, message) {
  await git(root, ['add', '-A'])
  const staged = await runGit(root, ['diff', '--cached', '--quiet'])
  const hasStaged = staged.code !== 0
  const headBefore = await runGit(root, ['rev-parse', 'HEAD'])
  if (!hasStaged) {
    return { committed: false, sha: headBefore.code === 0 ? headBefore.stdout.trim() : null }
  }
  const title = text(message) || `chore: dsh gitlab flow ${new Date().toISOString()}`
  await git(root, ['commit', '-m', title])
  const headAfter = await git(root, ['rev-parse', 'HEAD'])
  return { committed: true, sha: headAfter.stdout.trim(), title }
}

/** Create the GIT_ASKPASS helper directory for HTTPS pushes. */
function makeAskpass() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gitlab-flow-'))
  const script = path.join(directory, 'askpass.js')
  const source = [
    "process.stdout.write((String(process.argv[2] || '').toLowerCase().includes('username')",
    "  ? process.env.GITLAB_FLOW_USERNAME",
    "  : process.env.GITLAB_FLOW_SECRET) || '');",
    "process.stdout.write('\\n');",
  ].join('\n')
  fs.writeFileSync(script, source, 'utf8')
  const isWindows = process.platform === 'win32'
  const wrapper = path.join(directory, isWindows ? 'askpass.cmd' : 'askpass.sh')
  if (isWindows) {
    fs.writeFileSync(
      wrapper,
      `@echo off\r\n"%GITLAB_FLOW_NODE%" "%GITLAB_FLOW_ASKPASS_JS%" %*\r\n`,
      'utf8',
    )
  } else {
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "$GITLAB_FLOW_NODE" "$GITLAB_FLOW_ASKPASS_JS" "$@"\n`, 'utf8')
    fs.chmodSync(wrapper, 0o700)
  }
  return { directory, wrapper, script }
}

/** Refuse to leak a secret through a remote URL. */
function remoteUsesHttp(remoteUrl) {
  return /^https?:\/\//i.test(remoteUrl)
}

/**
 * Push HEAD to a branch on origin, authenticating HTTPS with the configured
 * credentials when the remote uses HTTP(S).
 * @param {string} root
 * @param {string} branch
 * @param {{ username?: string, password?: string, token?: string, timeoutMs?: number }} credentials
 */
export async function pushBranch(root, branch, credentials = {}) {
  if (!branch) throw flowError('invalid-branch', '推送分支为空')
  const remote = await runGit(root, ['remote', 'get-url', 'origin'])
  if (remote.code !== 0) throw flowError('missing-remote', '本地仓库没有 origin 远程，无法推送')
  const remoteUrl = remote.stdout.trim()
  const secret = text(credentials.token) || text(credentials.password)
  const username = text(credentials.username) || 'oauth2'
  if (!secret || !remoteUsesHttp(remoteUrl)) {
    const result = await runGit(root, ['push', '--porcelain', 'origin', `HEAD:refs/heads/${branch}`], {
      timeoutMs: credentials.timeoutMs ?? GIT_TIMEOUT_MS,
    })
    return { pushed: true, output: result.stdout.trim(), auth: false }
  }
  if (remoteUrl.includes('@')) {
    // Do not echo userinfo that may already be embedded in the remote URL.
    const sanitized = remoteUrl.replace(/\/\/[^/@]+@/, '//***@')
    if (sanitized.includes('***@') && !text(credentials.password) && !text(credentials.token)) {
      throw flowError('push-auth-missing', '远程地址包含凭据但未配置 GitLab 账号')
    }
  }
  const askpass = makeAskpass()
  const env = {
    GIT_ASKPASS: askpass.wrapper,
    GIT_TERMINAL_PROMPT: '0',
    GITLAB_FLOW_NODE: process.execPath,
    GITLAB_FLOW_ASKPASS_JS: askpass.script,
    GITLAB_FLOW_USERNAME: username,
    GITLAB_FLOW_SECRET: secret,
  }
  try {
    const result = await runGit(root, ['push', '--porcelain', 'origin', `HEAD:refs/heads/${branch}`], {
      env,
      timeoutMs: credentials.timeoutMs ?? GIT_TIMEOUT_MS,
    })
    return { pushed: true, output: result.stdout.trim(), auth: true }
  } finally {
    try {
      fs.rmSync(askpass.directory, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
}

/** Count commits on HEAD not present on a base ref; null when unknown. */
export async function countCommitsAhead(root, baseRef) {
  if (!baseRef) return null
  const result = await runGit(root, ['rev-list', '--count', `${baseRef}..HEAD`])
  if (result.code !== 0) return null
  const value = Number.parseInt(result.stdout.trim(), 10)
  return Number.isFinite(value) ? value : null
}

/** Local and remote branches plus the checked-out branch. */
export async function listBranches(root) {
  const currentResult = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const current = currentResult.code === 0 ? currentResult.stdout.trim() : null
  const localResult = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  const remoteResult = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
  const cleanup = value => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const local = cleanup(localResult.stdout).sort((a, b) => a.localeCompare(b))
  const remote = cleanup(remoteResult.stdout)
    .filter(name => !name.endsWith('/HEAD'))
    .sort((a, b) => a.localeCompare(b))
  const all = [...local, ...remote.filter(name => {
    const short = name.replace(/^[^/]+\//, '')
    return !local.includes(short)
  })]
  return { current, local, remote, all }
}

/**
 * Check out a local branch or create a local tracking branch from a remote one.
 * @param {string} root
 * @param {string} branch
 * @returns {Promise<{ branch: string, branches: Awaited<ReturnType<typeof listBranches>> }>}
 */
export async function switchBranch(root, branch) {
  const requested = text(branch).trim()
  if (!requested) throw flowError('invalid-branch', '请选择要切换的分支')
  const branches = await listBranches(root)
  const localName = branches.local.includes(requested)
    ? requested
    : requested.replace(/^[^/]+\//, '')
  let result
  if (branches.local.includes(localName)) {
    result = await runGit(root, ['checkout', localName])
  } else if (branches.remote.includes(requested)
    || branches.remote.some(name => name.replace(/^[^/]+\//, '') === localName)) {
    const remote = branches.remote.find(name => name === requested)
      ?? branches.remote.find(name => name.replace(/^[^/]+\//, '') === localName)
    result = await runGit(root, ['checkout', '-b', localName, '--track', remote])
  } else {
    throw flowError('unknown-branch', `本地和远程都没有分支：${requested}`)
  }
  if (result.code !== 0) {
    const message = (result.stderr || result.stdout).trim().slice(0, 1200)
    throw flowError('branch-switch-failed', `切换分支失败：${message || `退出码 ${result.code}`}`)
  }
  const next = await listBranches(root)
  return { branch: next.current ?? localName, branches: next }
}

/** Resolve a symbolic branch to a commit sha; null when it does not exist. */
export async function resolveRef(root, ref) {
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', ref])
  return result.code === 0 ? result.stdout.trim() : null
}

export { FlowError }
