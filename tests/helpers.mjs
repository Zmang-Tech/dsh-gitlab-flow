/**
 * Fixture helpers for the DSH GitLab flow plugin tests.
 *
 * Node builtins only. `createRepo()` builds a throwaway git repository with a local bare `origin`
 * remote so the plugin's Host half can commit, push and read Git status without touching the
 * network or the user's real repositories.
 *
 * @module helpers
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INITIAL_README = [
  '# dsh-gitlab-flow fixture repository',
  '',
  'This repository was created by tests/helpers.mjs for integration tests.',
  '',
].join('\n');

/** @returns {string} A deterministic-ish commit sha prefix. */
function shortSha(sha) {
  return String(sha).trim().slice(0, 8);
}

/**
 * Create a temporary git repository with an initial commit and a local bare `origin` remote.
 *
 * The repository:
 * - lives in a fresh directory under `os.tmpdir()`;
 * - has branch `main` checked out;
 * - has one initial commit (`chore: initial commit`);
 * - has `origin` pointing at a sibling bare repository, with `main` pushed and upstream set.
 *
 * @param {object} [options]
 * @param {string} [options.prefix='dsh-gitlab-flow-'] Temp directory name prefix.
 * @param {string} [options.authorName='Mock Developer'] Git author/committer name.
 * @param {string} [options.authorEmail='mock@example.com'] Git author/committer email.
 * @returns {{
 *   dir: string,
 *   remoteDir: string,
 *   run: (args: string[], options?: { cwd?: string, env?: Record<string, string> }) => string,
 *   commitFile: (filePath: string, content: string, message?: string) => string,
 *   headSha: () => string,
 *   currentBranch: () => string,
 *   status: () => string,
 *   cleanup: () => void,
 * }}
 */
export function createRepo(options = {}) {
  const authorName = options.authorName ?? 'Mock Developer';
  const authorEmail = options.authorEmail ?? 'mock@example.com';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'dsh-gitlab-flow-'));
  const dir = path.join(root, 'work');
  const remoteDir = path.join(root, 'origin.git');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });

  /** Environment used for every git invocation. */
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  /**
   * Run git synchronously and return stdout.
   * @param {string[]} args
   * @param {{ cwd?: string, env?: Record<string, string> }} [runOptions]
   * @returns {string}
   */
  function run(args, runOptions = {}) {
    if (!Array.isArray(args) || args.length === 0) {
      throw new TypeError('createRepo().run(args) expects a non-empty array of git arguments');
    }
    return execFileSync('git', args, {
      cwd: runOptions.cwd ?? dir,
      env: { ...env, ...runOptions.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  // A local bare repository acts as `origin`, so pushes stay on the machine.
  run(['init', '--bare', '--initial-branch=main', remoteDir], { cwd: root });
  run(['init', '--initial-branch=main']);
  run(['config', 'user.name', authorName]);
  run(['config', 'user.email', authorEmail]);
  run(['config', 'commit.gpgsign', 'false']);
  run(['config', 'core.autocrlf', 'false']);
  run(['remote', 'add', 'origin', remoteDir]);

  fs.writeFileSync(path.join(dir, 'README.md'), INITIAL_README, 'utf8');
  run(['add', '--all']);
  run(['commit', '-m', 'chore: initial commit']);
  run(['push', '--set-upstream', 'origin', 'main']);

  /** @returns {string} Current HEAD sha. */
  function headSha() {
    return run(['rev-parse', 'HEAD']).trim();
  }

  /** @returns {string} Current branch name. */
  function currentBranch() {
    return run(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  }

  /** @returns {string} `git status --short` output ('' when clean). */
  function status() {
    return run(['status', '--short']).trim();
  }

  /**
   * Write a file inside the work tree and commit it (creating parent directories as needed).
   * @param {string} filePath Path relative to the repository root.
   * @param {string} content UTF-8 file content.
   * @param {string} [message] Commit message; defaults to `chore: update <file>`.
   * @returns {string} The new HEAD sha.
   */
  function commitFile(filePath, content, message) {
    const absolute = path.join(dir, filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content, 'utf8');
    run(['add', '--all']);
    run(['commit', '-m', message ?? `chore: update ${filePath}`]);
    return headSha();
  }

  /** Remove the temporary directory tree (best effort on Windows). */
  function cleanup() {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  return { dir, remoteDir, run, commitFile, headSha, currentBranch, status, cleanup };
}

/**
 * Poll an (optionally async) predicate until it returns truthy or the timeout expires.
 *
 * Useful together with `tickOnRead: true` on the mock server, or when a Host half polls the mock
 * from a background task:
 *
 * ```js
 * await waitFor(() => mock.state.getPipeline(pipelineId)?.status === 'success');
 * ```
 *
 * @template T
 * @param {() => T | Promise<T>} predicate
 * @param {object} [options]
 * @param {number} [options.timeoutMs=5000]
 * @param {number} [options.intervalMs=25]
 * @param {string} [options.description='condition'] Used in the timeout error message.
 * @returns {Promise<T>} The first truthy predicate result.
 */
export async function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 25;
  const description = options.description ?? 'condition';
  const deadline = Date.now() + timeoutMs;
  /** @type {unknown} */
  let lastError;
  while (Date.now() <= deadline) {
    try {
      const value = await predicate();
      if (value) return /** @type {T} */ (value);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : '';
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for ${description}${suffix}`);
}
