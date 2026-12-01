/**
 * Dependency-free mock GitLab server for plugin integration tests.
 *
 * The server is intentionally deterministic: pipelines and jobs do NOT advance on a wall-clock
 * timer. Call `state.tick()` (or `mock.tick()`) to advance every active pipeline by one job
 * state transition. Alternatively pass `{ tickOnRead: true }` and every GET touching pipelines,
 * jobs or merge requests advances the state machine once before answering (useful for Host
 * halves that only poll).
 *
 * Supported web auth:  GET/POST /users/sign_in  (HTML form + CSRF token + _gitlab_session cookie)
 * Supported API auth:  PRIVATE-TOKEN header (default token "mock-pat") or a logged-in session
 *                      cookie (`Cookie: _gitlab_session=...`).
 *
 * Everything is in memory; only Node builtins are used and the HTTP listener is bound to
 * 127.0.0.1. Every request is recorded in `state.requests`.
 *
 * @module mock-gitlab
 */

import http from 'node:http';
import crypto from 'node:crypto';

/** Scenario names understood by {@link createMockGitLab}. */
export const SCENARIOS = Object.freeze([
  'success',
  'test-fail',
  'build-fail',
  'manual-build',
  'flaky',
  'no-pipeline',
  'merge-conflict',
]);

/** Default personal access token accepted by `/api/v4/*` when PRIVATE-TOKEN is configured. */
export const DEFAULT_TOKEN = 'mock-pat';

const MOCK_VERSION = '17.0.0-mock';
const DEFAULT_PROJECT_PATH = 'group/demo';
const PROJECT_CREATED_AT = '2024-01-01T00:00:00.000Z';
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ACTIVE_JOB_STATUSES = ['created', 'pending', 'running', 'scheduled'];
const TERMINAL_PIPELINE_STATUSES = ['success', 'failed', 'canceled', 'skipped'];

const DEFAULT_HEAD_SHA = sha1('mock-head-0');

// ---------------------------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------------------------

function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Parse a Cookie header into a Map. Values are URI-decoded when possible.
 * @param {string | undefined} headerValue
 * @returns {Map<string, string>}
 */
function parseCookies(headerValue) {
  const cookies = new Map();
  if (!headerValue) return cookies;
  for (const part of String(headerValue).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies.set(name, decodeURIComponent(value));
    } catch {
      cookies.set(name, value);
    }
  }
  return cookies;
}

/**
 * Turn URLSearchParams into a plain object. Repeated keys become arrays.
 * @param {URLSearchParams} params
 * @returns {Record<string, string | string[]>}
 */
function queryToObject(params) {
  /** @type {Record<string, string | string[]>} */
  const out = {};
  for (const [key, value] of params) {
    if (!(key in out)) {
      out[key] = value;
    } else if (Array.isArray(out[key])) {
      out[key].push(value);
    } else {
      out[key] = /** @type {string[]} */ ([out[key], value]);
    }
  }
  return out;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/**
 * Read a request body into a Buffer.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (error) => reject(error));
    req.on('aborted', () => reject(new Error('request aborted')));
  });
}

/**
 * Parse JSON / form-encoded request bodies. Returns `null` for empty bodies.
 * Invalid JSON is returned as `{ __invalidJson: true, raw }` so routes can answer 400.
 * @param {import('node:http').IncomingMessage} req
 * @param {Buffer} buffer
 */
function parseRequestBody(req, buffer) {
  if (!buffer || buffer.length === 0) return null;
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const text = buffer.toString('utf8');
  const tryJson = () => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  if (contentType.includes('json')) {
    const parsed = tryJson();
    return parsed === undefined ? { __invalidJson: true, raw: text } : parsed;
  }
  if (contentType.includes('x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  if (contentType.includes('multipart/form-data')) {
    // Not needed by the plugin; recorded so assertions can still see something useful.
    return { __multipart: true, raw: text };
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = tryJson();
    if (parsed !== undefined) return parsed;
  }
  if (text.includes('=')) return Object.fromEntries(new URLSearchParams(text));
  return text;
}

// ---------------------------------------------------------------------------------------------
// Tiny ZIP writer (store method, fixed timestamps => deterministic bytes) + CRC32
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Buffer} buffer */
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a valid minimal ZIP archive (no compression).
 * @param {Array<{ name: string, data: Buffer | string }>} entries
 * @returns {Buffer}
 */
function buildZip(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = 0x0021; // 1980-01-01
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

// ---------------------------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------------------------

/** @param {import('node:http').ServerResponse} res */
function baseHeaders() {
  return { 'Cache-Control': 'no-store', 'X-Mock-GitLab': '1' };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string | number>} [extraHeaders]
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...baseHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} html
 * @param {Record<string, string | number>} [extraHeaders]
 */
function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    ...baseHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string | number>} [extraHeaders]
 */
function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    ...baseHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {Buffer} buffer
 * @param {Record<string, string | number>} headers
 */
function sendBuffer(res, status, buffer, headers) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Length': buffer.length,
    ...baseHeaders(),
    ...headers,
  });
  res.end(buffer);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} location
 * @param {Record<string, string | number>} [extraHeaders]
 */
function sendRedirect(res, location, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(302, { Location: location, ...baseHeaders(), ...extraHeaders });
  res.end();
}

function createCounters() {
  return {
    requests: 0,
    apiRequests: 0,
    webRequests: 0,
    unauthorized: 0,
    loginAttempts: 0,
    logins: 0,
    loginFailures: 0,
    logout: 0,
    projectsFetched: 0,
    projectsListed: 0,
    pipelinesCreated: 0,
    pipelinesFetched: 0,
    pipelinesRetried: 0,
    pipelinesCanceled: 0,
    pipelinesListed: 0,
    jobsListed: 0,
    jobsFetched: 0,
    jobActions: 0,
    tracesFetched: 0,
    artifactsDownloaded: 0,
    artifactsUploaded: 0,
    mergeRequestsCreated: 0,
    mergeRequestsListed: 0,
    mergeRequestsFetched: 0,
    merges: 0,
    rejectedMerges: 0,
    pushes: 0,
    ticks: 0,
    csrfTokensIssued: 0,
    sessionsIssued: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// createMockGitLab
// ---------------------------------------------------------------------------------------------

/**
 * Create an in-memory mock GitLab instance. The returned object is not listening; call
 * `handleRequest(req, res)` from your own http.Server, or use {@link startMockGitLab} for a
 * ready-to-use listener.
 *
 * @param {object} [options]
 * @param {'success'|'test-fail'|'build-fail'|'manual-build'|'flaky'|'no-pipeline'|'merge-conflict'} [options.scenario='success']
 *   Initial scenario.
 * @param {string} [options.user='dev'] Web login + PAT identity username.
 * @param {string} [options.password='secret'] Web login password.
 * @param {string} [options.name] Display name of the user. Defaults to a title-cased username.
 * @param {string} [options.token='mock-pat'] Personal access token accepted via PRIVATE-TOKEN.
 * @param {string[]|string} [options.tokens] Additional accepted tokens (comma separated or array).
 * @param {boolean} [options.tickOnRead=false] Advance the pipeline state machine once per
 *   HTTP GET that touches pipelines/jobs/merge_requests.
 * @param {boolean} [options.autoCreatePipeline=true] Create a pipeline when an MR is created.
 * @param {string} [options.baseUrl='http://127.0.0.1:0'] Base URL used to build web_url fields.
 * @param {number} [options.projectId=42] Project numeric id.
 * @param {string} [options.projectPath='group/demo'] Project path_with_namespace.
 * @param {string} [options.defaultBranch='main'] Project default branch.
 * @returns {{
 *   state: object,
 *   options: object,
 *   setScenario: (name: string) => string,
 *   getScenario: () => string,
 *   reset: () => void,
 *   setBaseUrl: (baseUrl: string) => void,
 *   tick: (count?: number) => number,
 *   listen: (options?: { port?: number, host?: string }) => Promise<object>,
 *   handleRequest: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>,
 * }}
 */
export function createMockGitLab(options = {}) {
  if (options.scenario !== undefined && !SCENARIOS.includes(options.scenario)) {
    throw new Error(`Unknown scenario "${options.scenario}". Expected one of: ${SCENARIOS.join(', ')}`);
  }

  const extraTokens = Array.isArray(options.tokens)
    ? options.tokens.map(String)
    : typeof options.tokens === 'string'
      ? options.tokens.split(',').map((token) => token.trim()).filter(Boolean)
      : [];

  /** @type {Required<Pick<object, never>> & Record<string, any>} */
  const resolved = {
    scenario: options.scenario ?? 'success',
    user: options.user ?? 'dev',
    password: options.password ?? 'secret',
    name: options.name ?? titleCase(options.user ?? 'dev') + ' User',
    token: options.token ?? DEFAULT_TOKEN,
    tokens: extraTokens,
    tickOnRead: Boolean(options.tickOnRead),
    autoCreatePipeline: options.autoCreatePipeline !== false,
    baseUrl: String(options.baseUrl ?? 'http://127.0.0.1:0').replace(/\/+$/, ''),
    projectId: Number(options.projectId ?? 42),
    projectPath: String(options.projectPath ?? DEFAULT_PROJECT_PATH),
    defaultBranch: String(options.defaultBranch ?? 'main'),
  };

  const projectName = resolved.projectPath.split('/').pop() || resolved.projectPath;
  const projectGroup = resolved.projectPath.split('/').slice(0, -1).join('/') || 'group';

  /** @returns {string} Base URL without a trailing slash. */
  function base() {
    return state.baseUrl;
  }

  /** @returns {object} The serialized pod/namespace of the project. */
  function namespace() {
    return {
      id: 7,
      name: projectGroup,
      path: projectGroup,
      kind: 'group',
      full_path: projectGroup,
      parent_id: null,
      avatar_url: null,
      web_url: `${base()}/${projectGroup}`,
    };
  }

  /** @returns {object} The single in-memory project (internal representation). */
  function project() {
    return state.project;
  }

  // -------------------------------------------------------------------------------------------
  // Virtual monotonic clock: every generated timestamp is at least one second after the previous
  // one, so created_at < updated_at even inside tests that run in the same millisecond.
  // -------------------------------------------------------------------------------------------

  /** @returns {string} ISO-8601 timestamp. */
  function nextTimestamp() {
    state._tsSeq += 1;
    return new Date(state._epoch + state._tsSeq * 1000).toISOString();
  }

  /** @returns {object} A fresh user record (internal). */
  function makeUser() {
    return { id: 1, username: resolved.user, name: resolved.name };
  }

  /** @returns {object} Full GitLab user payload. */
  function serializeUser(user = state.users[0]) {
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      state: 'active',
      locked: false,
      avatar_url: null,
      web_url: `${base()}/${user.username}`,
      created_at: PROJECT_CREATED_AT,
      bio: '',
      location: '',
      public_email: '',
      skype: '',
      linkedin: '',
      twitter: '',
      discord: '',
      website_url: '',
      organization: '',
      job_title: '',
      pronouns: '',
      bot: false,
      work_information: null,
      followers: 0,
      following: 0,
      local_time: null,
      last_sign_in_at: PROJECT_CREATED_AT,
      confirmed_at: PROJECT_CREATED_AT,
      last_activity_on: '2024-01-01',
      email: `${user.username}@example.com`,
      theme_id: 1,
      color_scheme_id: 1,
      projects_limit: 100000,
      current_sign_in_at: PROJECT_CREATED_AT,
      identities: [],
      can_create_group: true,
      can_create_project: true,
      two_factor_enabled: false,
      external: false,
      private_profile: false,
      commit_email: `${user.username}@example.com`,
    };
  }

  /** @returns {object} Compact user payload used for authors / pipeline user. */
  function userSummary(user = state.users[0]) {
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      state: 'active',
      avatar_url: null,
      web_url: `${base()}/${user.username}`,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Project / pipeline / job / merge-request serializers
  // -------------------------------------------------------------------------------------------

  /** @returns {object} GitLab project payload. */
  function serializeProject() {
    const currentProject = project();
    return {
      id: currentProject.id,
      description: 'Mock GitLab project used for DSH plugin integration tests.',
      name: currentProject.name,
      name_with_namespace: `${projectGroup} / ${currentProject.name}`,
      path: currentProject.path,
      path_with_namespace: currentProject.path_with_namespace,
      created_at: PROJECT_CREATED_AT,
      default_branch: currentProject.default_branch,
      tag_list: [],
      topics: [],
      ssh_url_to_repo: `git@127.0.0.1:${currentProject.path_with_namespace}.git`,
      http_url_to_repo: `${base()}/${currentProject.path_with_namespace}.git`,
      web_url: `${base()}/${currentProject.path_with_namespace}`,
      readme_url: null,
      avatar_url: null,
      forks_count: 0,
      star_count: 0,
      last_activity_at: PROJECT_CREATED_AT,
      namespace: namespace(),
      _links: {
        self: `${base()}/api/v4/projects/${currentProject.id}`,
        issues: `${base()}/${currentProject.path_with_namespace}/-/issues`,
        merge_requests: `${base()}/${currentProject.path_with_namespace}/-/merge_requests`,
        repo_branches: `${base()}/${currentProject.path_with_namespace}/-/branches`,
        labels: `${base()}/${currentProject.path_with_namespace}/-/labels`,
        events: `${base()}/${currentProject.path_with_namespace}/-/events`,
        members: `${base()}/${currentProject.path_with_namespace}/-/project_members`,
      },
      visibility: 'private',
      permissions: { project_access: null, group_access: { access_level: 50 } },
    };
  }

  /** @returns {object} GitLab commit payload. */
  function makeCommit(sha, title) {
    const createdAt = nextTimestamp();
    return {
      id: sha,
      short_id: sha.slice(0, 8),
      title: title || `Mock commit for ${sha.slice(0, 8)}`,
      message: title || `Mock commit for ${sha.slice(0, 8)}`,
      author_name: resolved.name,
      author_email: `${resolved.user}@example.com`,
      authored_date: createdAt,
      committer_name: resolved.name,
      committer_email: `${resolved.user}@example.com`,
      committed_date: createdAt,
      created_at: createdAt,
      parent_ids: [],
      web_url: `${base()}/${project().path_with_namespace}/-/commit/${sha}`,
    };
  }

  /**
   * @param {object} pipeline
   * @returns {object} GitLab pipeline payload.
   */
  function serializePipeline(pipeline) {
    return {
      id: pipeline.id,
      iid: pipeline.iid,
      project_id: project().id,
      sha: pipeline.sha,
      ref: pipeline.ref,
      status: pipeline.status,
      source: pipeline.source,
      created_at: pipeline.created_at,
      updated_at: pipeline.updated_at,
      started_at: pipeline.started_at,
      finished_at: pipeline.finished_at,
      web_url: pipeline.web_url,
      before_sha: '0000000000000000000000000000000000000000',
      tag: false,
      yaml_errors: null,
      user: userSummary(),
      commit: pipeline.commit,
      name: null,
      detailed_status: {
        icon: `status_${pipeline.status}`,
        text: pipeline.status,
        label: pipeline.status,
        group: TERMINAL_PIPELINE_STATUSES.includes(pipeline.status) ? 'completed' : 'running',
        tooltip: `Pipeline ${pipeline.status}`,
        has_details: true,
        details_path: `/pipelines/${pipeline.id}`,
        illustration: null,
        favicon: '',
      },
    };
  }

  /**
   * Ensure the artifacts metadata of a successful build job exists.
   * @param {object} job Internal job record.
   */
  function ensureArtifacts(job) {
    if (job._zipBuffer) return;
    const info = [
      `job_name=${job.name}`,
      `job_id=${job.id}`,
      `ref=${job.ref}`,
      `sha=${job.commit?.id ?? state.headSha}`,
      `pipeline_id=${job.pipeline_id}`,
      `results=ok`,
      '',
    ].join('\n');
    job._zipBuffer = buildZip([
      { name: 'build/info.txt', data: info },
      { name: 'build/version.txt', data: `${MOCK_VERSION}\n` },
    ]);
    const trace = buildTrace(job);
    job.artifacts = [
      {
        file_type: 'archive',
        size: job._zipBuffer.length,
        filename: 'artifacts.zip',
        file_format: 'zip',
      },
      {
        file_type: 'trace',
        size: Buffer.byteLength(trace, 'utf8'),
        filename: 'job.log',
        file_format: 'raw',
      },
      { file_type: 'metadata', size: 42, filename: 'metadata.gz', file_format: 'gzip' },
    ];
    job.artifacts_file = { filename: 'artifacts.zip', size: job._zipBuffer.length };
  }

  /**
   * @param {object} job Internal job record.
   * @returns {object} GitLab job payload (as returned by the jobs endpoints).
   */
  function serializeJob(job) {
    const pipeline = getPipeline(job.pipeline_id);
    return {
      id: job.id,
      status: job.status,
      stage: job.stage,
      name: job.name,
      ref: job.ref,
      tag: false,
      coverage: null,
      allow_failure: job.allow_failure,
      created_at: job.created_at,
      started_at: job.started_at,
      finished_at: job.finished_at,
      erased_at: null,
      duration: job.duration,
      queued_duration: job.queued_duration,
      when: job.when,
      manual: job.manual,
      web_url: job.web_url,
      artifacts: job.artifacts.map((artifact) => ({ ...artifact })),
      artifacts_file: job.artifacts_file ? { ...job.artifacts_file } : null,
      commit: job.commit,
      runner: job.status === 'running' || job.status === 'success' ? { id: 1, description: 'mock-runner', active: true, runner_type: 'instance_type' } : null,
      failure_reason: job.failure_reason ?? null,
      pipeline: pipeline
        ? { id: pipeline.id, iid: pipeline.iid, project_id: pipeline.project_id, sha: pipeline.sha, ref: pipeline.ref, status: pipeline.status }
        : null,
    };
  }

  /**
   * @param {object} mr Internal merge request record.
   * @returns {object} GitLab merge request payload.
   */
  function serializeMergeRequest(mr) {
    const pipelines = mr.pipelineIds.map((id) => getPipeline(id)).filter(Boolean);
    const headPipeline = pipelines.length > 0 ? pipelines[pipelines.length - 1] : null;
    return {
      id: mr.id,
      iid: mr.iid,
      project_id: project().id,
      title: mr.title,
      description: mr.description ?? '',
      state: mr.state,
      created_at: mr.created_at,
      updated_at: mr.updated_at,
      merged_at: mr.mergedAt ?? null,
      closed_at: null,
      target_branch: mr.targetBranch,
      source_branch: mr.sourceBranch,
      upvotes: 0,
      downvotes: 0,
      author: userSummary(),
      assignee: null,
      assignees: [],
      reviewers: [],
      source_project_id: project().id,
      target_project_id: project().id,
      labels: [],
      draft: false,
      work_in_progress: false,
      milestone: null,
      merge_when_pipeline_succeeds: false,
      merge_status: mr.mergeStatus,
      detailed_merge_status: mr.detailedMergeStatus,
      sha: mr.sha,
      merge_commit_sha: mr.mergeCommitSha ?? null,
      squash_commit_sha: null,
      discussion_locked: null,
      should_remove_source_branch: Boolean(mr.removeSourceBranch),
      force_remove_source_branch: false,
      prepared_at: mr.createdAt ?? PROJECT_CREATED_AT,
      allow_collaboration: false,
      allow_maintainer_to_push: false,
      web_url: mr.webUrl,
      references: {
        short: `!${mr.iid}`,
        relative: `!${mr.iid}`,
        full: `${project().path_with_namespace}!${mr.iid}`,
      },
      diff_refs: {
        base_sha: state.baseSha,
        head_sha: mr.sha,
        start_sha: state.baseSha,
      },
      has_conflicts: mr.hasConflicts,
      blocking_discussions_resolved: true,
      user_notes_count: 0,
      changes_count: '1',
      pipeline: headPipeline ? serializePipeline(headPipeline) : null,
      head_pipeline: headPipeline ? serializePipeline(headPipeline) : null,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Scenario engine
  // -------------------------------------------------------------------------------------------

  /**
   * Compute the planned outcome of each job of a pipeline for a scenario / attempt number.
   * @param {string} scenario
   * @param {number} ordinal 1-based creation index of the pipeline under the current scenario.
   * @returns {Record<'functional-test'|'full-test'|'build', 'success'|'failed'|'skipped'|'manual'>}
   */
  function planFor(scenario, ordinal) {
    /** @type {Record<string, 'success'|'failed'|'skipped'|'manual'>} */
    const allSuccess = {
      'functional-test': 'success',
      'full-test': 'success',
      build: 'success',
    };
    switch (scenario) {
      case 'test-fail':
      case 'flaky':
        // First pipeline under this scenario fails its functional tests; later pipelines pass.
        return ordinal <= 1
          ? { 'functional-test': 'failed', 'full-test': 'skipped', build: 'skipped' }
          : { ...allSuccess };
      case 'build-fail':
        return { ...allSuccess, build: 'failed' };
      case 'manual-build':
        return { ...allSuccess, build: 'manual' };
      case 'merge-conflict':
      case 'no-pipeline':
      case 'success':
      default:
        return { ...allSuccess };
    }
  }

  /**
   * Apply the current scenario plan to a pipeline and its jobs.
   * @param {object} pipeline
   */
  function applyScenarioPlan(pipeline) {
    pipeline.plan = planFor(state.scenario, pipeline.ordinal);
    for (const job of pipeline.jobs) {
      job.plan = pipeline.plan[job.name] ?? 'success';
      job.manual = job.plan === 'manual';
      job.when = job.manual ? 'manual' : 'on_success';
    }
  }

  /** @returns {number} Number of transition steps applied. */
  function tick(count = 1) {
    const rounds = Math.max(1, Math.floor(Number(count) || 1));
    let applied = 0;
    for (let round = 0; round < rounds; round += 1) {
      let changedThisRound = 0;
      for (const pipeline of state.pipelines) {
        if (advancePipeline(pipeline)) changedThisRound += 1;
      }
      applied += changedThisRound;
      state.tickCount += 1;
      if (changedThisRound === 0) break;
    }
    state.counters.ticks = state.tickCount;
    return applied;
  }

  /**
   * Advance one pipeline by at most one job-state transition.
   * @param {object} pipeline
   * @returns {boolean} True when a transition happened.
   */
  function advancePipeline(pipeline) {
    if (!['created', 'pending', 'running'].includes(pipeline.status)) return false;

    const running = pipeline.jobs.find((job) => job.status === 'running');
    if (running) return finishJob(pipeline, running);

    const next = pipeline.jobs.find((job) => job.status === 'created' || job.status === 'pending');
    if (!next) {
      refreshPipelineStatus(pipeline);
      return false;
    }

    if (next.plan === 'manual') {
      next.status = 'manual';
      next.started_at = null;
      next.queued_duration = null;
      pipeline.status = 'manual';
      pipeline.updated_at = nextTimestamp();
      return true;
    }
    if (next.plan === 'skipped') {
      next.status = 'skipped';
      pipeline.updated_at = nextTimestamp();
      refreshPipelineStatus(pipeline);
      return true;
    }

    next.status = 'running';
    next.started_at = nextTimestamp();
    next.queued_duration = Math.round((0.1 + (next.id % 7) / 10) * 10) / 10;
    pipeline.status = 'running';
    pipeline.updated_at = nextTimestamp();
    return true;
  }

  /**
   * Finish the currently running job of a pipeline according to its scenario plan.
   * @param {object} pipeline
   * @param {object} job
   * @returns {boolean}
   */
  function finishJob(pipeline, job) {
    job.finished_at = nextTimestamp();
    job.duration = Math.round((0.8 + (job.id % 9) * 0.35) * 100) / 100;

    if (job.plan === 'failed' || job.plan === 'skipped') {
      job.status = 'failed';
      job.failure_reason = 'script_failure';
      for (const other of pipeline.jobs) {
        if (other !== job && ACTIVE_JOB_STATUSES.includes(other.status)) {
          other.status = 'skipped';
        }
      }
    } else {
      job.status = 'success';
      job.failure_reason = null;
      if (job.name === 'build') {
        ensureArtifacts(job);
        state.counters.artifactsUploaded += 1;
      }
    }

    refreshPipelineStatus(pipeline);
    return true;
  }

  /**
   * Recompute pipeline status from its job statuses.
   * @param {object} pipeline
   */
  function refreshPipelineStatus(pipeline) {
    const statuses = pipeline.jobs.map((job) => job.status);
    const hasActive = statuses.some((status) => ACTIVE_JOB_STATUSES.includes(status));
    /** @type {string} */
    let status;
    if (statuses.includes('failed')) {
      status = 'failed';
    } else if (statuses.includes('canceled')) {
      status = 'canceled';
    } else if (hasActive) {
      status = 'running';
    } else if (statuses.every((value) => value === 'success' || value === 'skipped')) {
      status = 'success';
    } else if (statuses.includes('manual')) {
      status = 'manual';
    } else {
      status = 'running';
    }

    pipeline.status = status;
    pipeline.updated_at = nextTimestamp();
    if (TERMINAL_PIPELINE_STATUSES.includes(status)) {
      if (!pipeline.finished_at) pipeline.finished_at = pipeline.updated_at;
    } else {
      pipeline.finished_at = null;
    }
  }

  /**
   * Reset a pipeline back to the running state using the *current* scenario, so tests can switch
   * `setScenario('success')` and retry to simulate "the fix worked".
   * @param {object} pipeline
   */
  function retryPipeline(pipeline) {
    applyScenarioPlan(pipeline);
    for (const job of pipeline.jobs) {
      job.status = job.plan === 'skipped' ? 'created' : 'pending';
      job.started_at = null;
      job.finished_at = null;
      job.duration = null;
      job.queued_duration = null;
      job.failure_reason = null;
      if (job.name === 'build') {
        job.artifacts = [];
        job.artifacts_file = null;
        job._zipBuffer = null;
      }
    }
    pipeline.status = 'running';
    pipeline.finished_at = null;
    pipeline.updated_at = nextTimestamp();
    state.counters.pipelinesRetried += 1;
    return pipeline;
  }

  /**
   * Perform a GitLab job action on an internal job record.
   * @param {object} job
   * @param {'cancel'|'retry'|'play'} action
   * @returns {{ ok: true, job: object } | { ok: false, status: number, body: object }}
   */
  function jobAction(job, action) {
    const pipeline = getPipeline(job.pipeline_id);
    if (!pipeline) return { ok: false, status: 404, body: { message: '404 Not Found' } };

    if (action === 'cancel') {
      if (!['created', 'pending', 'running', 'manual', 'scheduled'].includes(job.status)) {
        return { ok: false, status: 400, body: { message: ['400 Bad Request'] } };
      }
      job.status = 'canceled';
      job.finished_at = nextTimestamp();
      for (const other of pipeline.jobs) {
        if (other !== job && ACTIVE_JOB_STATUSES.includes(other.status)) {
          other.status = 'skipped';
        }
      }
      refreshPipelineStatus(pipeline);
    } else if (action === 'retry') {
      applyScenarioPlan(pipeline);
      const index = pipeline.jobs.indexOf(job);
      for (let i = index; i < pipeline.jobs.length; i += 1) {
        const target = pipeline.jobs[i];
        target.status = i === index ? 'pending' : 'created';
        target.started_at = null;
        target.finished_at = null;
        target.duration = null;
        target.queued_duration = null;
        target.failure_reason = null;
        if (target.name === 'build') {
          target.artifacts = [];
          target.artifacts_file = null;
          target._zipBuffer = null;
        }
      }
      pipeline.status = 'running';
      pipeline.finished_at = null;
      pipeline.updated_at = nextTimestamp();
    } else if (action === 'play') {
      if (!job.manual && job.plan !== 'manual' && job.status !== 'manual') {
        return { ok: false, status: 400, body: { message: ['400 Bad Request'] } };
      }
      job.manual = true;
      job.when = 'manual';
      job.status = 'running';
      job.started_at = nextTimestamp();
      job.finished_at = null;
      job.failure_reason = null;
      pipeline.status = 'running';
      pipeline.finished_at = null;
      pipeline.updated_at = nextTimestamp();
    } else {
      return { ok: false, status: 404, body: { message: '404 Not Found' } };
    }
    return { ok: true, job };
  }

  // -------------------------------------------------------------------------------------------
  // Pipeline / job / MR state factories
  // -------------------------------------------------------------------------------------------

  /**
   * Create a job record belonging to a pipeline.
   * @param {object} pipeline
   * @param {string} name
   * @param {string} stage
   * @returns {object}
   */
  function makeJob(pipeline, name, stage) {
    state._jobSeq += 1;
    return {
      id: state._jobSeq,
      name,
      stage,
      status: 'created',
      when: 'on_success',
      manual: false,
      allow_failure: false,
      created_at: pipeline.created_at,
      started_at: null,
      finished_at: null,
      duration: null,
      queued_duration: null,
      artifacts: [],
      artifacts_file: null,
      ref: pipeline.ref,
      pipeline_id: pipeline.id,
      web_url: `${base()}/${project().path_with_namespace}/-/jobs/${state._jobSeq}`,
      commit: pipeline.commit,
      plan: 'success',
      failure_reason: null,
      _zipBuffer: null,
    };
  }

  /**
   * Create a pipeline with the fixed stage layout: functional(functional-test, full-test),
   * build(build). The first job starts as `running` immediately.
   * @param {{ ref?: string, sha?: string, source?: string }} [options]
   * @returns {object} Internal pipeline record.
   */
  function createPipelineRecord(options = {}) {
    state._pipelineSeq += 1;
    state._pipelineIidSeq += 1;
    state._pipelineOrdinal += 1;
    const id = state._pipelineSeq;
    const sha = options.sha || state.headSha;
    const ref = options.ref || project().default_branch;
    const createdAt = nextTimestamp();
    /** @type {object} */
    const pipeline = {
      id,
      iid: state._pipelineIidSeq,
      project_id: project().id,
      source: options.source || 'push',
      ref,
      sha,
      status: 'running',
      web_url: `${base()}/${project().path_with_namespace}/-/pipelines/${id}`,
      created_at: createdAt,
      updated_at: createdAt,
      started_at: createdAt,
      finished_at: null,
      ordinal: state._pipelineOrdinal,
      commit: makeCommit(sha, `Mock commit on ${ref}`),
      jobs: [],
      plan: null,
    };
    for (const [name, stage] of [
      ['functional-test', 'functional'],
      ['full-test', 'functional'],
      ['build', 'build'],
    ]) {
      pipeline.jobs.push(makeJob(pipeline, name, stage));
    }
    applyScenarioPlan(pipeline);
    const first = pipeline.jobs[0];
    first.status = 'running';
    first.started_at = nextTimestamp();
    first.queued_duration = 0.2;
    state.pipelines.push(pipeline);
    state.counters.pipelinesCreated += 1;
    return pipeline;
  }

  /**
   * Attach a pipeline to a merge request (records it in the MR pipelines list + head_pipeline).
   * @param {object} mr
   * @param {object} pipeline
   */
  function attachPipelineToMr(mr, pipeline) {
    mr.pipelineIds.push(pipeline.id);
    pipeline.mergeRequestIid = mr.iid;
    mr.updated_at = nextTimestamp();
  }

  /**
   * @param {number} id
   * @returns {object | null}
   */
  function getPipeline(id) {
    return state.pipelines.find((pipeline) => pipeline.id === Number(id)) ?? null;
  }

  /**
   * @param {number} iid
   * @returns {object | null}
   */
  function getMergeRequest(iid) {
    return state.mergeRequests.find((mr) => mr.iid === Number(iid)) ?? null;
  }

  /**
   * @param {number} id
   * @returns {object | null}
   */
  function getJob(id) {
    for (const pipeline of state.pipelines) {
      const job = pipeline.jobs.find((candidate) => candidate.id === Number(id));
      if (job) return job;
    }
    return null;
  }

  /**
   * Tick a pipeline until it reaches a terminal state (or becomes `manual` and stops).
   * @param {number | object} pipelineOrId
   * @param {{ maxTicks?: number }} [options]
   * @returns {object | null} Internal pipeline record.
   */
  function runPipelineToCompletion(pipelineOrId, options = {}) {
    const pipeline = typeof pipelineOrId === 'object' ? pipelineOrId : getPipeline(pipelineOrId);
    if (!pipeline) return null;
    const maxTicks = Math.max(1, Number(options.maxTicks) || 100);
    for (let i = 0; i < maxTicks; i += 1) {
      if (TERMINAL_PIPELINE_STATUSES.includes(pipeline.status) || pipeline.status === 'manual') {
        return pipeline;
      }
      if (tick(1) === 0) return pipeline;
    }
    return pipeline;
  }

  // -------------------------------------------------------------------------------------------
  // Merge requests
  // -------------------------------------------------------------------------------------------

  /**
   * Create a merge request, optionally creating and attaching a pipeline for it.
   * @param {object} body Request body (source_branch, target_branch, title, ...).
   * @param {boolean} [createPipeline=true]
   * @returns {{ status: number, body: object }}
   */
  function createMergeRequest(body, createPipeline = true) {
    const payload = body && typeof body === 'object' ? body : {};
    const sourceBranch = String(payload.source_branch ?? payload.sourceBranch ?? '').trim();
    if (!sourceBranch) {
      return { status: 400, body: { message: ['source_branch is missing'] } };
    }
    const targetBranch = String(payload.target_branch ?? payload.targetBranch ?? project().default_branch).trim();
    const existing = state.mergeRequests.find(
      (mr) => mr.state === 'opened' && mr.sourceBranch === sourceBranch && mr.targetBranch === targetBranch,
    );
    if (existing) {
      return {
        status: 409,
        body: {
          message: [`Another open merge request already exists for this source branch: !${existing.iid}`],
        },
      };
    }

    state._mrSeq += 1;
    state._mrIidSeq += 1;
    state._mrIdSeq += 1;
    const now = nextTimestamp();
    const conflict = state.scenario === 'merge-conflict';
    /** @type {object} */
    const mr = {
      id: state._mrIdSeq,
      iid: state._mrIidSeq,
      title: String(payload.title ?? `Draft: ${sourceBranch}`),
      description: String(payload.description ?? ''),
      state: 'opened',
      sourceBranch,
      targetBranch,
      sha: state.headSha,
      webUrl: `${base()}/${project().path_with_namespace}/-/merge_requests/${state._mrIidSeq}`,
      createdAt: now,
      updated_at: now,
      mergedAt: null,
      mergeCommitSha: null,
      mergeStatus: conflict ? 'cannot_be_merged' : 'can_be_merged',
      detailedMergeStatus: conflict ? 'conflict' : 'mergeable',
      hasConflicts: conflict,
      removeSourceBranch: Boolean(payload.remove_source_branch),
      pipelineIds: [],
      author: state.users[0],
    };
    state.mergeRequests.push(mr);
    state.counters.mergeRequestsCreated += 1;

    if (createPipeline && resolved.autoCreatePipeline && state.scenario !== 'no-pipeline') {
      const pipeline = createPipelineRecord({ ref: sourceBranch, sha: mr.sha, source: 'push' });
      attachPipelineToMr(mr, pipeline);
    }
    return { status: 201, body: serializeMergeRequest(mr) };
  }

  /**
   * @param {object} mr
   * @param {object} body
   * @returns {{ status: number, body: object }}
   */
  function mergeMergeRequest(mr, body) {
    if (mr.state !== 'opened') {
      state.counters.rejectedMerges += 1;
      return { status: 405, body: { message: ['405 Method Not Allowed'] } };
    }
    if (mr.hasConflicts || mr.detailedMergeStatus === 'conflict') {
      state.counters.rejectedMerges += 1;
      return { status: 405, body: { message: ['405 Method Not Allowed'] } };
    }
    const sha = body && typeof body === 'object' ? body.sha : undefined;
    if (sha && sha !== mr.sha) {
      state.counters.rejectedMerges += 1;
      return { status: 405, body: { message: ['405 Method Not Allowed'] } };
    }
    const now = nextTimestamp();
    mr.state = 'merged';
    mr.mergedAt = now;
    mr.updated_at = now;
    mr.mergeStatus = 'can_be_merged';
    mr.detailedMergeStatus = 'merged';
    mr.mergeCommitSha = sha1(`merge-${mr.iid}-${mr.sha}`);
    state.counters.merges += 1;
    return { status: 200, body: serializeMergeRequest(mr) };
  }

  // -------------------------------------------------------------------------------------------
  // Test helper mutations exposed on `state` (push, create pipeline, attach pipeline, ...)
  // -------------------------------------------------------------------------------------------

  /**
   * Simulate a push: update the head sha and create a pipeline for every open MR matching the
   * branch (or for the given/default branch when no MR matches). Handy for the `flaky` scenario.
   * @param {{ sha?: string, branch?: string }} [options]
   * @returns {object[]} Internal pipeline records created by the push.
   */
  function push(options = {}) {
    state.pushCount += 1;
    state.counters.pushes += 1;
    const previousSha = state.headSha;
    state.headSha = options.sha || sha1(`mock-head-${state.pushCount}:${previousSha}`);
    const branch = options.branch ? String(options.branch) : null;
    const targets = state.mergeRequests.filter(
      (mr) => mr.state === 'opened' && (!branch || mr.sourceBranch === branch),
    );
    /** @type {object[]} */
    const pipelines = [];
    for (const mr of targets) {
      mr.sha = state.headSha;
      mr.updated_at = nextTimestamp();
      const pipeline = createPipelineRecord({ ref: mr.sourceBranch, sha: state.headSha, source: 'push' });
      attachPipelineToMr(mr, pipeline);
      pipelines.push(pipeline);
    }
    if (pipelines.length === 0) {
      pipelines.push(createPipelineRecord({ ref: branch || project().default_branch, sha: state.headSha, source: 'push' }));
    }
    return pipelines;
  }

  /**
   * Create a new pipeline for a ref (and attach it to a matching open MR, if any).
   * @param {{ ref?: string, sha?: string, source?: string, attach?: boolean }} [options]
   * @returns {object} Internal pipeline record.
   */
  function createPipelineFromApi(options = {}) {
    const pipeline = createPipelineRecord({
      ref: options.ref || project().default_branch,
      sha: options.sha || state.headSha,
      source: options.source || 'api',
    });
    if (options.attach !== false) {
      const mr = state.mergeRequests.find(
        (candidate) => candidate.state === 'opened' && candidate.sourceBranch === pipeline.ref,
      );
      if (mr) attachPipelineToMr(mr, pipeline);
    }
    return pipeline;
  }

  /**
   * Attach a pipeline to an MR on demand. Used by the `no-pipeline` scenario to simulate a
   * pipeline appearing after the Host's initial polling window.
   * @param {number} iid
   * @returns {object} Internal pipeline record.
   */
  function attachPipeline(iid) {
    const mr = getMergeRequest(iid);
    if (!mr) throw new Error(`Unknown merge request iid ${iid}`);
    const pipeline = createPipelineRecord({ ref: mr.sourceBranch, sha: mr.sha, source: 'push' });
    attachPipelineToMr(mr, pipeline);
    return pipeline;
  }

  /** @param {string} scenarioName */
  function setScenario(scenarioName) {
    if (!SCENARIOS.includes(scenarioName)) {
      throw new Error(`Unknown scenario "${scenarioName}". Expected one of: ${SCENARIOS.join(', ')}`);
    }
    state.scenario = scenarioName;
    state._pipelineOrdinal = 0; // "first pipeline" counters restart with the scenario
    return state.scenario;
  }

  /** @returns {string} */
  function getScenario() {
    return state.scenario;
  }

  /** @param {string} sha */
  function setHeadSha(sha) {
    const value = String(sha || '').trim();
    if (!value) throw new Error('setHeadSha requires a non-empty sha');
    state.headSha = value;
    return state.headSha;
  }

  // -------------------------------------------------------------------------------------------
  // Artifact + trace builders
  // -------------------------------------------------------------------------------------------

  /**
   * @param {object} job Internal job record.
   * @returns {string} ANSI-coloured multi-line job trace.
   */
  function buildTrace(job) {
    const lines = [
      '\x1b[0K\x1b[0;33mRunning with gitlab-runner 17.0.0 (mock) on mock-local\x1b[0;m',
      `\x1b[0K\x1b[32;1mPreparing the "shell" executor\x1b[0;m`,
      `\x1b[0K\x1b[32;1mUsing shell executor...\x1b[0;m`,
      `\x1b[0K\x1b[32;1m$ ./ci/run-${job.name}.sh\x1b[0;m`,
      `\x1b[0K[1/3] Preparing environment for ${job.name} (stage=${job.stage})\x1b[0;m`,
      `\x1b[0K[2/3] Running checks for ref ${job.ref}\x1b[0;m`,
      '\x1b[0K[3/3] Collecting results\x1b[0;m',
    ];

    if (job.status === 'failed') {
      lines.push('\x1b[0K\x1b[31;1m✖ 1 test failed\x1b[0;m');
      lines.push('\x1b[0K\x1b[31;1mERROR: Job failed: exit code 1\x1b[0;m');
    } else if (job.status === 'success') {
      if (job.name === 'build') {
        lines.push('\x1b[0K\x1b[32;1mUploading artifacts for successful job\x1b[0;m');
        lines.push('\x1b[0Kbuild/info.txt: found 1 matching artifact files\x1b[0;m');
        lines.push('\x1b[0Kbuild/version.txt: found 1 matching artifact files\x1b[0;m');
      } else {
        lines.push('\x1b[0K\x1b[32;1m✔ all tests passed\x1b[0;m');
      }
      lines.push('\x1b[0K\x1b[32;1mJob succeeded\x1b[0;m');
    } else if (job.status === 'manual') {
      lines.push('\x1b[0K\x1b[33;1mThis job is manual, it does not run automatically.\x1b[0;m');
    } else if (job.status === 'canceled') {
      lines.push('\x1b[0K\x1b[33;1mJob was canceled\x1b[0;m');
    } else if (job.status === 'skipped') {
      lines.push('\x1b[0K\x1b[33;1mJob was skipped\x1b[0;m');
    } else if (job.status === 'running') {
      lines.push(`\x1b[0K\x1b[36;1m... still running (job ${job.id})\x1b[0;m`);
    } else {
      lines.push('\x1b[0K\x1b[36;1mWaiting for runner to pick up this job...\x1b[0;m');
    }

    lines.push(`\x1b[0K\x1b[0;90mJob completed on mock-runner (job=${job.id}, pipeline=${job.pipeline_id})\x1b[0;m`);
    return `${lines.join('\n')}\n`;
  }

  /** @param {object} job */
  function ensureZip(job) {
    ensureArtifacts(job);
    return job._zipBuffer;
  }

  const ARTIFACT_FILES = Object.freeze({
    'job.log': { filename: 'job.log', contentType: 'text/plain; charset=utf-8', builder: (job) => Buffer.from(buildTrace(job), 'utf8') },
    'metadata.gz': { filename: 'metadata.gz', contentType: 'application/gzip', builder: () => Buffer.from('mock-gitlab-artifact-metadata\n', 'utf8') },
    'build/info.txt': {
      filename: 'info.txt',
      contentType: 'text/plain; charset=utf-8',
      builder: (job) => Buffer.from(`build artifact for job ${job.id} (${job.name})\nsha=${job.commit?.id ?? ''}\n`, 'utf8'),
    },
    'build/version.txt': {
      filename: 'version.txt',
      contentType: 'text/plain; charset=utf-8',
      builder: () => Buffer.from(`${MOCK_VERSION}\n`, 'utf8'),
    },
  });

  /**
   * Resolve a single artifact file within a job's archive.
   * @param {object} job
   * @param {string} artifactPath
   * @returns {{ filename: string, contentType: string, data: Buffer } | null}
   */
  function resolveArtifactFile(job, artifactPath) {
    const normalized = artifactPath.replace(/^\/+/, '');
    const entry = ARTIFACT_FILES[normalized];
    if (entry) {
      return { filename: entry.filename, contentType: entry.contentType, data: entry.builder(job) };
    }
    if (normalized.endsWith('info.txt')) {
      return {
        filename: normalized.split('/').pop(),
        contentType: 'text/plain; charset=utf-8',
        data: Buffer.from(`build artifact for job ${job.id} (${job.name})\n`, 'utf8'),
      };
    }
    return null;
  }

  // -------------------------------------------------------------------------------------------
  // Auth helpers
  // -------------------------------------------------------------------------------------------

  /** @returns {string} A new `_gitlab_session` Set-Cookie header value. */
  function sessionCookie(sessionId) {
    return `_gitlab_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax`;
  }

  /** @returns {{ id: string, user: string | null, csrf: string, createdAt: string }} */
  function createSession() {
    state._sessionSeq += 1;
    const id = `${randomHex(8)}${state._sessionSeq.toString(16)}`;
    const session = { id, user: null, csrf: randomHex(16), createdAt: PROJECT_CREATED_AT };
    state.sessions.set(id, session);
    state.counters.sessionsIssued += 1;
    return session;
  }

  /** @param {{ csrf: string }} session */
  function rememberCsrf(session) {
    state.issuedCsrfTokens.add(session.csrf);
    state.counters.csrfTokensIssued += 1;
    return session.csrf;
  }

  /**
   * HTML for the web sign-in page. Contains the meta csrf-token and the hidden authenticity_token
   * input required by the Host's password-login flow.
   * @param {{ csrf: string }} session
   * @param {{ error?: string, login?: string }} [extra]
   * @returns {string}
   */
  function signInPage(session, extra = {}) {
    const csrf = rememberCsrf(session);
    const error = extra.error
      ? `<div class="flash flash-alert">${escapeHtml(extra.error)}</div>`
      : '';
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Sign in · GitLab</title>
  <meta name="csrf-token" content="${csrf}">
</head>
<body class="sign-in-page">
  <h1>Sign in to GitLab</h1>
  ${error}
  <form action="/users/sign_in" method="post">
    <input type="hidden" name="authenticity_token" value="${csrf}">
    <label for="user_login">Username or email</label>
    <input type="text" name="user[login]" id="user_login" value="${escapeHtml(extra.login ?? '')}" autofocus>
    <label for="user_password">Password</label>
    <input type="password" name="user[password]" id="user_password">
    <button type="submit">Sign in</button>
  </form>
</body>
</html>`;
  }

  /**
   * Describe the auth material of a request. `valid` is true only for a known PAT or a logged-in
   * session cookie; this is what gates `/api/v4/*`.
   * @param {import('node:http').IncomingMessage} req
   * @returns {{ mode: 'private-token' | 'session' | 'none', valid: boolean, username: string | null, token?: string, sessionId?: string }}
   */
  function describeAuth(req) {
    const headerToken = req.headers['private-token'];
    const authorization = req.headers.authorization;
    let token = Array.isArray(headerToken) ? headerToken[0] : headerToken;
    if (!token && typeof authorization === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
      if (match) token = match[1];
    }
    if (typeof token === 'string' && token.trim() !== '') {
      const candidate = token.trim();
      const accepted = candidate === resolved.token || resolved.tokens.includes(candidate);
      return {
        mode: 'private-token',
        valid: accepted,
        username: accepted ? resolved.user : null,
        token: candidate,
      };
    }

    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies.get('_gitlab_session');
    if (sessionId) {
      const session = state.sessions.get(sessionId);
      if (session && session.user) {
        return { mode: 'session', valid: true, username: session.user, sessionId };
      }
      return { mode: 'none', valid: false, username: null, sessionId };
    }
    return { mode: 'none', valid: false, username: null };
  }

  // -------------------------------------------------------------------------------------------
  // Request-record assertion helpers (exposed on state)
  // -------------------------------------------------------------------------------------------

  /**
   * @typedef {object} RequestFilter
   * @property {string} [method]
   * @property {string} [path] Exact raw pathname.
   * @property {string} [pathIncludes]
   * @property {string} [pathPrefix]
   * @property {'private-token'|'session'|'none'} [authMode]
   * @property {Record<string, string | number>} [query] Partial query string match.
   * @property {Record<string, string | number>} [body] Partial body field match (form/JSON).
   */

  /**
   * @param {RequestFilter} [filters]
   * @returns {object[]} Recorded requests matching all given filters.
   */
  function requestsFor(filters = {}) {
    return state.requests.filter((request) => {
      if (filters.method && request.method !== String(filters.method).toUpperCase()) return false;
      if (filters.path && request.path !== filters.path) return false;
      if (filters.pathIncludes && !request.path.includes(filters.pathIncludes)) return false;
      if (filters.pathPrefix && !request.path.startsWith(filters.pathPrefix)) return false;
      if (filters.authMode && request.auth.mode !== filters.authMode) return false;
      if (filters.query) {
        for (const [key, value] of Object.entries(filters.query)) {
          if (String(request.query?.[key] ?? '') !== String(value)) return false;
        }
      }
      if (filters.body) {
        for (const [key, value] of Object.entries(filters.body)) {
          const recorded = request.body;
          if (!recorded || typeof recorded !== 'object') return false;
          if (String(recorded[key] ?? '') !== String(value)) return false;
        }
      }
      return true;
    });
  }

  /**
   * @param {RequestFilter} [filters]
   * @returns {number}
   */
  function countRequests(filters = {}) {
    return requestsFor(filters).length;
  }

  // -------------------------------------------------------------------------------------------
  // State creation / reset
  // -------------------------------------------------------------------------------------------

  /** @type {Record<string, any>} */
  const state = {
    baseUrl: resolved.baseUrl,
    options: resolved,
    scenario: resolved.scenario,
    project: null,
    users: [],
    headSha: DEFAULT_HEAD_SHA,
    baseSha: sha1('mock-base'),
    pushCount: 0,
    mergeRequests: [],
    pipelines: [],
    requests: [],
    errors: [],
    sessions: new Map(),
    issuedCsrfTokens: new Set(),
    counters: createCounters(),
    tickCount: 0,
    _epoch: Date.now(),
    _tsSeq: 0,
    _pipelineSeq: 0,
    _pipelineIidSeq: 0,
    _pipelineOrdinal: 0,
    _jobSeq: 1000,
    _mrSeq: 0,
    _mrIidSeq: 0,
    _mrIdSeq: 500,
    _sessionSeq: 0,
  };

  /** Rebuild all mutable in-memory state (keeps the configured scenario fresh again). */
  function resetState() {
    state.scenario = resolved.scenario;
    state.project = {
      id: resolved.projectId,
      name: projectName,
      path: projectName,
      path_with_namespace: resolved.projectPath,
      default_branch: resolved.defaultBranch,
      avatar_url: null,
    };
    state.users = [makeUser()];
    state.headSha = DEFAULT_HEAD_SHA;
    state.baseSha = sha1('mock-base');
    state.pushCount = 0;
    state.mergeRequests = [];
    state.pipelines = [];
    state.requests = [];
    state.errors = [];
    state.sessions = new Map();
    state.issuedCsrfTokens = new Set();
    state.counters = createCounters();
    state.tickCount = 0;
    state._epoch = Date.now();
    state._tsSeq = 0;
    state._pipelineSeq = 0;
    state._pipelineIidSeq = 0;
    state._pipelineOrdinal = 0;
    state._jobSeq = 1000;
    state._mrSeq = 0;
    state._mrIidSeq = 0;
    state._mrIdSeq = 500;
    state._sessionSeq = 0;
  }
  resetState();

  // Attach the public helper surface used by tests.
  state.tick = tick;
  state.setScenario = setScenario;
  state.getScenario = getScenario;
  state.getPipeline = getPipeline;
  state.getMergeRequest = getMergeRequest;
  state.getJob = getJob;
  state.attachPipeline = attachPipeline;
  state.push = push;
  state.createPipeline = createPipelineFromApi;
  state.setHeadSha = setHeadSha;
  state.runPipelineToCompletion = runPipelineToCompletion;
  state.retryPipeline = (pipelineId) => {
    const pipeline = getPipeline(pipelineId);
    if (!pipeline) return null;
    return retryPipeline(pipeline);
  };
  state.playJob = (jobId) => {
    const job = getJob(jobId);
    return job ? jobAction(job, 'play') : null;
  };
  state.requestsFor = requestsFor;
  state.countRequests = countRequests;
  state.clearRequests = () => {
    state.requests.length = 0;
  };
  state.reset = resetState;

  // -------------------------------------------------------------------------------------------
  // HTTP routing: web
  // -------------------------------------------------------------------------------------------

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} segments Decoded path segments.
   * @param {any} body
   */
  function handleWeb(req, res, url, segments, body) {
    const method = req.method ?? 'GET';

    if (segments.length === 0 && method === 'GET') {
      const auth = describeAuth(req);
      if (auth.valid) {
        sendHtml(res, 200, '<!DOCTYPE html><html><head><title>GitLab</title></head><body><h1>GitLab mock dashboard</h1></body></html>');
        return;
      }
      sendRedirect(res, '/users/sign_in');
      return;
    }

    if (segments[0] === 'users' && segments[1] === 'sign_in') {
      if (method === 'GET' && segments.length === 2) {
        const cookies = parseCookies(req.headers.cookie);
        let session = state.sessions.get(cookies.get('_gitlab_session'));
        let setCookie;
        if (!session) {
          session = createSession();
          setCookie = sessionCookie(session.id);
        }
        sendHtml(res, 200, signInPage(session), setCookie ? { 'Set-Cookie': setCookie } : {});
        return;
      }
      if (method === 'POST' && segments.length === 2) {
        handleSignInPost(req, res, body);
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    if (segments[0] === 'users' && segments[1] === 'sign_out' && method === 'POST') {
      const cookies = parseCookies(req.headers.cookie);
      const session = state.sessions.get(cookies.get('_gitlab_session'));
      if (session) session.user = null;
      state.counters.logout += 1;
      sendRedirect(res, '/users/sign_in', { 'Set-Cookie': sessionCookie(cookies.get('_gitlab_session') ?? '') });
      return;
    }

    sendHtml(res, 404, '<!DOCTYPE html><html><body><h1>404 Not Found</h1></body></html>');
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {any} body
   */
  function handleSignInPost(req, res, body) {
    state.counters.loginAttempts += 1;
    const cookies = parseCookies(req.headers.cookie);
    const existingSession = state.sessions.get(cookies.get('_gitlab_session'));
    if (!body || typeof body !== 'object' || body.__invalidJson || body.__multipart) {
      const session = existingSession ?? createSession();
      sendHtml(
        res,
        422,
        signInPage(session, { error: 'Invalid authenticity token' }),
        { 'Set-Cookie': sessionCookie(session.id) },
      );
      return;
    }
    const token = body.authenticity_token ?? body['authenticity_token'];
    const sessionForPage = existingSession ?? createSession();
    const csrfOk = typeof token === 'string' && token.length > 0
      && ((existingSession && token === existingSession.csrf) || state.issuedCsrfTokens.has(token));
    if (!csrfOk) {
      state.counters.loginFailures += 1;
      sendHtml(
        res,
        422,
        signInPage(sessionForPage, { error: 'Invalid authenticity token' }),
        { 'Set-Cookie': sessionCookie(sessionForPage.id) },
      );
      return;
    }

    const login = body['user[login]'] ?? body.login ?? body.username ?? '';
    const password = body['user[password]'] ?? body.password ?? '';
    if (String(login) !== resolved.user || String(password) !== resolved.password) {
      state.counters.loginFailures += 1;
      sendHtml(
        res,
        200,
        signInPage(sessionForPage, { error: 'Invalid Login or password', login: String(login) }),
        { 'Set-Cookie': sessionCookie(sessionForPage.id) },
      );
      return;
    }

    sessionForPage.user = resolved.user;
    state.counters.logins += 1;
    sendRedirect(res, '/', { 'Set-Cookie': sessionCookie(sessionForPage.id) });
  }

  // -------------------------------------------------------------------------------------------
  // HTTP routing: API
  // -------------------------------------------------------------------------------------------

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} segments
   * @param {any} body
   */
  function handleApi(req, res, url, segments, body) {
    const method = req.method ?? 'GET';
    const auth = describeAuth(req);
    if (!auth.valid) {
      state.counters.unauthorized += 1;
      sendJson(res, 401, { message: '401 Unauthorized' }, { 'WWW-Authenticate': 'Basic realm="GitLab"' });
      return;
    }

    if (resolved.tickOnRead && method === 'GET') {
      const touched = segments.slice(2).join('/');
      if (/(pipelines|jobs|merge_requests)/.test(touched)) tick(1);
    }

    const rest = segments.slice(2);
    if (rest.length === 0) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }

    if (rest.length === 1 && rest[0] === 'user' && method === 'GET') {
      sendJson(res, 200, serializeUser());
      return;
    }
    if (rest.length === 1 && rest[0] === 'version' && method === 'GET') {
      sendJson(res, 200, { version: MOCK_VERSION, revision: 'mock', enterprise: false });
      return;
    }

    if (rest[0] === 'projects') {
      if (rest.length === 1) {
        if (method !== 'GET') {
          sendJson(res, 405, { message: '405 Method Not Allowed' });
          return;
        }
        handleProjectList(req, res, url);
        return;
      }
      const resolvedProject = resolveProject(rest[1]);
      if (!resolvedProject) {
        sendJson(res, 404, { message: '404 Project Not Found' });
        return;
      }
      handleProjectApi(req, res, url, rest.slice(2), body);
      return;
    }

    sendJson(res, 404, { message: '404 Not Found' });
  }

  /**
   * @param {string} projectIdentifier Decoded numeric id or path_with_namespace.
   * @returns {object | null}
   */
  function resolveProject(projectIdentifier) {
    const raw = String(projectIdentifier ?? '');
    if (/^\d+$/.test(raw)) {
      return Number(raw) === project().id ? project() : null;
    }
    const normalized = raw.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    return normalized === String(project().path_with_namespace).toLowerCase() ? project() : null;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  function handleProjectList(req, res, url) {
    state.counters.projectsListed += 1;
    const search = String(url.searchParams.get('search') ?? '').toLowerCase();
    const candidates = search
      ? [serializeProject()].filter(
        (candidate) => candidate.path_with_namespace.toLowerCase().includes(search)
          || candidate.name.toLowerCase().includes(search),
      )
      : [serializeProject()];
    const { items, headers } = paginate(candidates, url);
    sendJson(res, 200, items, headers);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} rest Path segments after `/projects/:id`.
   * @param {any} body
   */
  function handleProjectApi(req, res, url, rest, body) {
    const method = req.method ?? 'GET';

    if (rest.length === 0) {
      if (method === 'GET') {
        state.counters.projectsFetched += 1;
        sendJson(res, 200, serializeProject());
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    if (rest[0] === 'pipelines') {
      handlePipelines(req, res, url, rest.slice(1), body);
      return;
    }
    if (rest[0] === 'jobs') {
      handleJobs(req, res, url, rest.slice(1));
      return;
    }
    if (rest[0] === 'merge_requests') {
      handleMergeRequests(req, res, url, rest.slice(1), body);
      return;
    }
    if (rest[0] === 'pipeline' && rest.length === 1 && method === 'POST') {
      const payload = body && typeof body === 'object' ? body : {};
      const pipeline = createPipelineFromApi({
        ref: payload.ref ? String(payload.ref) : undefined,
        sha: payload.sha ? String(payload.sha) : undefined,
        source: 'api',
      });
      sendJson(res, 201, serializePipeline(pipeline));
      return;
    }

    sendJson(res, 404, { message: '404 Not Found' });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} rest Path segments after `/projects/:id/pipelines`.
   * @param {any} body
   */
  function handlePipelines(req, res, url, rest, body) {
    const method = req.method ?? 'GET';

    if (rest.length === 0) {
      if (method !== 'GET') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      state.counters.pipelinesListed += 1;
      const ref = url.searchParams.get('ref');
      const status = url.searchParams.get('status');
      const source = url.searchParams.get('source');
      const sha = url.searchParams.get('sha');
      const scopes = collectScopes(url);
      const pipelines = [...state.pipelines]
        .sort((a, b) => b.id - a.id)
        .filter((pipeline) => {
          if (ref && pipeline.ref !== ref) return false;
          if (status && pipeline.status !== status) return false;
          if (source && pipeline.source !== source) return false;
          if (sha && pipeline.sha !== sha) return false;
          if (scopes.length > 0 && !scopes.includes(pipeline.status)) return false;
          return true;
        });
      const { items, headers } = paginate(pipelines, url);
      sendJson(res, 200, items.map(serializePipeline), headers);
      return;
    }

    const pipelineId = Number.parseInt(rest[0], 10);
    if (!Number.isFinite(pipelineId)) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }
    const pipeline = getPipeline(pipelineId);
    if (!pipeline) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }

    if (rest.length === 1) {
      if (method === 'GET') {
        state.counters.pipelinesFetched += 1;
        sendJson(res, 200, serializePipeline(pipeline));
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    const action = rest[1];
    if (action === 'jobs' && rest.length === 2) {
      if (method !== 'GET') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      state.counters.jobsListed += 1;
      const scopes = collectScopes(url);
      const jobs = pipeline.jobs
        .filter((job) => scopes.length === 0 || scopes.includes(job.status))
        .map(serializeJob);
      const { items, headers } = paginate(jobs, url, 100);
      sendJson(res, 200, items, headers);
      return;
    }
    if (action === 'retry' && rest.length === 2) {
      if (method !== 'POST') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      retryPipeline(pipeline);
      sendJson(res, 201, serializePipeline(pipeline));
      return;
    }
    if (action === 'cancel' && rest.length === 2) {
      if (method !== 'POST') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      for (const job of pipeline.jobs) {
        if (ACTIVE_JOB_STATUSES.includes(job.status)) {
          job.status = 'canceled';
          job.finished_at = nextTimestamp();
        }
      }
      refreshPipelineStatus(pipeline);
      pipeline.status = 'canceled';
      state.counters.pipelinesCanceled += 1;
      sendJson(res, 200, serializePipeline(pipeline));
      return;
    }
    if (action === 'test_report' && method === 'GET') {
      sendJson(res, 200, { total_count: 0, success_count: 0, failed_count: 0, skipped_count: 0, errored_count: 0, test_suites: [] });
      return;
    }

    sendJson(res, 404, { message: '404 Not Found' });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} rest Path segments after `/projects/:id/jobs`.
   */
  function handleJobs(req, res, url, rest) {
    const method = req.method ?? 'GET';

    if (rest.length === 0) {
      if (method !== 'GET') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      state.counters.jobsListed += 1;
      const scopes = collectScopes(url);
      const jobs = [...state.pipelines]
        .sort((a, b) => b.id - a.id)
        .flatMap((pipeline) => pipeline.jobs)
        .sort((a, b) => b.id - a.id)
        .filter((job) => scopes.length === 0 || scopes.includes(job.status))
        .map(serializeJob);
      const { items, headers } = paginate(jobs, url, 100);
      sendJson(res, 200, items, headers);
      return;
    }

    const jobId = Number.parseInt(rest[0], 10);
    if (!Number.isFinite(jobId)) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }
    const job = getJob(jobId);
    if (!job) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }

    if (rest.length === 1) {
      if (method === 'GET') {
        state.counters.jobsFetched += 1;
        sendJson(res, 200, serializeJob(job));
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    const action = rest[1];
    if (action === 'trace' && rest.length === 2) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      state.counters.tracesFetched += 1;
      sendText(res, 200, buildTrace(job));
      return;
    }
    if (action === 'artifacts') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      if (job.artifacts.length === 0) {
        sendJson(res, 404, { message: '404 Not Found' });
        return;
      }
      if (rest.length === 2) {
        const zip = ensureZip(job);
        state.counters.artifactsDownloaded += 1;
        sendBuffer(res, 200, zip, {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="artifacts.zip"',
        });
        return;
      }
      const artifactPath = rest.slice(2).join('/');
      const artifactFile = resolveArtifactFile(job, artifactPath);
      if (!artifactFile) {
        sendJson(res, 404, { message: '404 Not Found' });
        return;
      }
      state.counters.artifactsDownloaded += 1;
      sendBuffer(res, 200, artifactFile.data, {
        'Content-Type': artifactFile.contentType,
        'Content-Disposition': `attachment; filename="${artifactFile.filename}"`,
      });
      return;
    }
    if (['cancel', 'retry', 'play'].includes(action) && rest.length === 2) {
      if (method !== 'POST') {
        sendJson(res, 405, { message: '405 Method Not Allowed' });
        return;
      }
      const result = jobAction(job, action);
      state.counters.jobActions += 1;
      if (!result.ok) {
        sendJson(res, result.status, result.body);
        return;
      }
      sendJson(res, 200, serializeJob(result.job));
      return;
    }

    sendJson(res, 404, { message: '404 Not Found' });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @param {string[]} rest Path segments after `/projects/:id/merge_requests`.
   * @param {any} body
   */
  function handleMergeRequests(req, res, url, rest, body) {
    const method = req.method ?? 'GET';

    if (rest.length === 0) {
      if (method === 'GET') {
        state.counters.mergeRequestsListed += 1;
        const stateFilter = url.searchParams.get('state') ?? 'all';
        const sourceBranch = url.searchParams.get('source_branch');
        const targetBranch = url.searchParams.get('target_branch');
        const iidsParam = url.searchParams.get('iids[]') ?? url.searchParams.get('iids');
        const iids = iidsParam
          ? String(iidsParam).split(',').map((value) => Number.parseInt(value, 10)).filter(Number.isFinite)
          : [];
        const mergeRequests = [...state.mergeRequests]
          .sort((a, b) => b.iid - a.iid)
          .filter((mr) => {
            if (stateFilter !== 'all' && mr.state !== stateFilter) return false;
            if (sourceBranch && mr.sourceBranch !== sourceBranch) return false;
            if (targetBranch && mr.targetBranch !== targetBranch) return false;
            if (iids.length > 0 && !iids.includes(mr.iid)) return false;
            return true;
          });
        const { items, headers } = paginate(mergeRequests, url);
        sendJson(res, 200, items.map(serializeMergeRequest), headers);
        return;
      }
      if (method === 'POST') {
        const result = createMergeRequest(body);
        if (result.status >= 400) {
          sendJson(res, result.status, result.body);
          return;
        }
        sendJson(res, result.status, result.body);
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    const iid = Number.parseInt(rest[0], 10);
    if (!Number.isFinite(iid)) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }
    const mr = getMergeRequest(iid);
    if (!mr) {
      sendJson(res, 404, { message: '404 Not Found' });
      return;
    }

    if (rest.length === 1) {
      if (method === 'GET') {
        state.counters.mergeRequestsFetched += 1;
        sendJson(res, 200, serializeMergeRequest(mr));
        return;
      }
      if (method === 'PUT') {
        const payload = body && typeof body === 'object' ? body : {};
        if (payload.title !== undefined) mr.title = String(payload.title);
        if (payload.description !== undefined) mr.description = String(payload.description);
        if (payload.target_branch !== undefined) mr.targetBranch = String(payload.target_branch);
        mr.updated_at = nextTimestamp();
        sendJson(res, 200, serializeMergeRequest(mr));
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }

    const action = rest[1];
    if (action === 'merge' && rest.length === 2 && method === 'PUT') {
      const result = mergeMergeRequest(mr, body);
      sendJson(res, result.status, result.body);
      return;
    }
    if (action === 'pipelines' && rest.length === 2) {
      if (method === 'GET') {
        const pipelines = mr.pipelineIds.map((id) => getPipeline(id)).filter(Boolean);
        const { items, headers } = paginate(pipelines, url);
        sendJson(res, 200, items.map(serializePipeline), headers);
        return;
      }
      if (method === 'POST') {
        const pipeline = createPipelineRecord({ ref: mr.sourceBranch, sha: mr.sha, source: 'push' });
        attachPipelineToMr(mr, pipeline);
        sendJson(res, 201, serializePipeline(pipeline));
        return;
      }
      sendJson(res, 405, { message: '405 Method Not Allowed' });
      return;
    }
    if (action === 'commits' && rest.length === 2 && method === 'GET') {
      sendJson(res, 200, [mr.sha ? makeCommit(mr.sha, mr.title) : null].filter(Boolean));
      return;
    }

    sendJson(res, 404, { message: '404 Not Found' });
  }

  // -------------------------------------------------------------------------------------------
  // Pagination / scope helpers
  // -------------------------------------------------------------------------------------------

  /**
   * @param {URL} url
   * @returns {string[]}
   */
  function collectScopes(url) {
    return [...url.searchParams.getAll('scope[]'), ...url.searchParams.getAll('scope')];
  }

  /**
   * @param {any[]} list
   * @param {URL} url
   * @param {number} [defaultPerPage=20]
   * @returns {{ items: any[], headers: Record<string, string> }}
   */
  function paginate(list, url, defaultPerPage = 20) {
    const perPage = clampInt(url.searchParams.get('per_page'), defaultPerPage, 1, 100);
    const page = clampInt(url.searchParams.get('page'), 1, 1, 10000);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const items = list.slice((page - 1) * perPage, page * perPage);
    return {
      items,
      headers: {
        'X-Total': String(total),
        'X-Total-Pages': String(totalPages),
        'X-Page': String(page),
        'X-Per-Page': String(perPage),
        'X-Next-Page': page < totalPages ? String(page + 1) : '',
        'X-Prev-Page': page > 1 ? String(page - 1) : '',
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Top-level request handler
  // -------------------------------------------------------------------------------------------

  /**
   * Node http handler. Records the request in `state.requests` and dispatches to the web or API
   * router.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @returns {Promise<void>}
   */
  async function handleRequest(req, res) {
    const startedAt = Date.now();
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { message: '400 Bad Request' });
      return;
    }

    /** @type {string[]} */
    let segments;
    try {
      segments = url.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
    } catch {
      sendJson(res, 400, { message: '400 Bad Request' });
      return;
    }

    const isApi = segments[0] === 'api' && segments[1] === 'v4';
    state.counters.requests += 1;
    if (isApi) state.counters.apiRequests += 1;
    else state.counters.webRequests += 1;

    /** @type {Record<string, any>} */
    const record = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: queryToObject(url.searchParams),
      body: null,
      auth: null,
      status: 0,
      at: new Date().toISOString(),
    };
    state.requests.push(record);

    try {
      const buffer = await readRequestBody(req);
      const body = parseRequestBody(req, buffer);
      record.body = body;
      record.auth = describeAuth(req);

      if (body && typeof body === 'object' && body.__invalidJson) {
        sendJson(res, 400, { message: ['Invalid JSON request body'] });
        return;
      }
      if (isApi) {
        handleApi(req, res, url, segments, body);
      } else {
        handleWeb(req, res, url, segments, body);
      }
    } catch (error) {
      state.errors.push({
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        at: new Date().toISOString(),
      });
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 500, { message: '500 Internal Server Error' });
      }
    } finally {
      record.status = res.statusCode;
      record.durationMs = Date.now() - startedAt;
    }
  }

  /** @type {Record<string, any>} */
  const core = {
    state,
    options: resolved,
    setScenario,
    getScenario,
    reset: resetState,
    setBaseUrl(baseUrl) {
      state.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '');
    },
    tick,
    handleRequest,
  };
  /**
   * Convenience: create + bind an HTTP listener for this core (same result as startMockGitLab).
   * @param {{ port?: number, host?: string }} [listenOptions]
   */
  core.listen = (listenOptions = {}) => listenWithMockGitLab(core, listenOptions);
  return core;
}

// ---------------------------------------------------------------------------------------------
// startMockGitLab
// ---------------------------------------------------------------------------------------------

/**
 * Start a mock GitLab HTTP server bound to 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=0] TCP port; `0` picks a free port.
 * @param {string} [options.host='127.0.0.1'] Bind host (kept on localhost by default).
 * @param {string} [options.scenario='success'] Initial scenario, see {@link SCENARIOS}.
 * @param {string} [options.user='dev'] Web login / PAT identity username.
 * @param {string} [options.password='secret'] Web login password.
 * @param {string} [options.name] Display name for the user.
 * @param {string} [options.token='mock-pat'] Accepted PRIVATE-TOKEN value.
 * @param {string[]|string} [options.tokens] Extra accepted tokens.
 * @param {boolean} [options.tickOnRead=false] Advance the state machine on each polling GET.
 * @param {boolean} [options.autoCreatePipeline=true] Auto-create a pipeline for new MRs.
 * @returns {Promise<{
 *   url: string,
 *   host: string,
 *   port: number,
 *   state: object,
 *   options: object,
 *   mock: object,
 *   server: import('node:http').Server,
 *   setScenario: (name: string) => string,
 *   getScenario: () => string,
 *   reset: () => void,
 *   tick: (count?: number) => number,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startMockGitLab(options = {}) {
  const { port = 0, host = '127.0.0.1', ...mockOptions } = options;
  const mock = createMockGitLab(mockOptions);
  return listenWithMockGitLab(mock, { port, host });
}

/**
 * Bind an already-created mock GitLab core to an `http.Server` on 127.0.0.1.
 * @param {object} mock Core object returned by createMockGitLab().
 * @param {{ port?: number, host?: string }} [options]
 * @returns {Promise<{
 *   url: string,
 *   host: string,
 *   port: number,
 *   state: object,
 *   options: object,
 *   mock: object,
 *   server: import('node:http').Server,
 *   setScenario: (name: string) => string,
 *   getScenario: () => string,
 *   reset: () => void,
 *   tick: (count?: number) => number,
 *   close: () => Promise<void>,
 * }>}
 */
async function listenWithMockGitLab(mock, options = {}) {
  const { port = 0, host = '127.0.0.1' } = options;
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    mock.handleRequest(req, res).catch((error) => {
      mock.state.errors.push({
        message: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ message: '500 Internal Server Error' }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(undefined);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : Number(port);
  const baseUrl = `http://${host}:${boundPort}`;
  mock.setBaseUrl(baseUrl);

  let closed = false;
  /** @returns {Promise<void>} */
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      };
      if (!server.listening) {
        finish();
        return;
      }
      server.close(() => finish());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      // Safety net so a stuck keep-alive connection can never hang test teardown.
      setTimeout(finish, 2000).unref?.();
    });
  }

  return {
    url: baseUrl,
    host,
    port: boundPort,
    state: mock.state,
    options: mock.options,
    mock,
    server,
    setScenario: (name) => mock.setScenario(name),
    getScenario: () => mock.getScenario(),
    reset: () => mock.reset(),
    tick: (count) => mock.tick(count),
    close,
  };
}

/** @param {string} value */
function titleCase(value) {
  return String(value || '').charAt(0).toUpperCase() + String(value || '').slice(1);
}
