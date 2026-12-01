/**
 * Smoke + scenario integration tests for the dependency-free mock GitLab server.
 *
 * Run with:
 *   node --test tests/mock-gitlab.test.mjs
 *
 * The tests only use Node builtins (`node:test`, `node:assert/strict`) and the global `fetch`.
 * They exercise the full Host-plugin weather: web-form login (CSRF + `_gitlab_session` cookie),
 * cookie/PAT API auth, project lookup by encoded path, MR creation with an attached pipeline,
 * deterministic ticks, job traces, artifact download and request-log assertions.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startMockGitLab } from './mock-gitlab.mjs';

const PAT = 'mock-pat';
const TERMINAL_PIPELINE_STATUSES = new Set(['success', 'failed', 'canceled', 'skipped']);

// --- tiny HTTP helpers -----------------------------------------------------------------------

/** @param {Response} res */
function setCookieHeader(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    const cookies = res.headers.getSetCookie();
    return cookies.length > 0 ? cookies[0] : '';
  }
  return res.headers.get('set-cookie') ?? '';
}

/** @param {Response} res */
function sessionCookie(res) {
  return setCookieHeader(res).split(';')[0].trim();
}

/**
 * GET /users/sign_in and extract the CSRF token, hidden input token and session cookie.
 * @param {string} baseUrl
 */
async function fetchSignInPage(baseUrl) {
  const res = await fetch(`${baseUrl}/users/sign_in`, { redirect: 'manual' });
  const html = await res.text();
  const metaToken = /<meta name="csrf-token" content="([^"]+)">/.exec(html)?.[1];
  const hiddenToken = /<input type="hidden" name="authenticity_token" value="([^"]+)">/.exec(html)?.[1];
  return {
    res,
    html,
    metaToken,
    hiddenToken,
    cookie: sessionCookie(res),
    rawSetCookie: setCookieHeader(res),
  };
}

/**
 * POST the login form.
 * @param {string} baseUrl
 * @param {{ user?: string, password?: string, csrf: string, cookie?: string }} fields
 */
async function postLogin(baseUrl, fields) {
  const form = new URLSearchParams({
    'user[login]': fields.user ?? 'dev',
    'user[password]': fields.password ?? 'secret',
    authenticity_token: fields.csrf,
  });
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (fields.cookie) headers.cookie = fields.cookie;
  return fetch(`${baseUrl}/users/sign_in`, {
    method: 'POST',
    headers,
    body: form,
    redirect: 'manual',
  });
}

/**
 * Call the mock API and return the parsed JSON/text.
 * @param {string} baseUrl
 * @param {string} path
 * @param {{ method?: string, token?: string | null, cookie?: string, body?: unknown, headers?: Record<string, string> }} [options]
 */
async function api(baseUrl, path, options = {}) {
  /** @type {Record<string, string>} */
  const headers = { ...(options.headers ?? {}) };
  if (options.token !== null) headers['PRIVATE-TOKEN'] = options.token ?? PAT;
  if (options.cookie) headers.cookie = options.cookie;
  let payload;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: payload,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { res, status: res.status, json, text, headers: res.headers };
}

/** Tick a pipeline until it reaches a terminal status (or maxTicks). */
function tickUntilTerminal(mock, pipelineId, maxTicks = 30) {
  const pipeline = mock.state.getPipeline(pipelineId);
  assert.ok(pipeline, `pipeline ${pipelineId} should exist`);
  for (let i = 0; i < maxTicks && !TERMINAL_PIPELINE_STATUSES.has(pipeline.status); i += 1) {
    mock.state.tick();
  }
  return pipeline;
}

/** Tick a pipeline until it reaches a specific status (or maxTicks). */
function tickUntilStatus(mock, pipelineId, status, maxTicks = 30) {
  const pipeline = mock.state.getPipeline(pipelineId);
  assert.ok(pipeline, `pipeline ${pipelineId} should exist`);
  for (let i = 0; i < maxTicks && pipeline.status !== status; i += 1) {
    mock.state.tick();
  }
  return pipeline;
}

/** Fetch all jobs of a pipeline through the API. */
async function fetchPipelineJobs(mock, pipelineId) {
  const response = await api(mock.url, `/api/v4/projects/42/pipelines/${pipelineId}/jobs?per_page=100`);
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.json));
  return response.json;
}

/** Create a merge request through the API. */
async function createMergeRequest(mock, overrides = {}) {
  const response = await api(mock.url, '/api/v4/projects/42/merge_requests', {
    method: 'POST',
    body: {
      source_branch: 'dsh/flow-demo',
      target_branch: 'main',
      title: 'DSH flow smoke MR',
      remove_source_branch: true,
      ...overrides,
    },
  });
  return response;
}

// --- main end-to-end smoke test --------------------------------------------------------------

test('mock GitLab: web login, cookie auth, project, MR, pipeline ticks, artifacts and request log', async () => {
  const mock = await startMockGitLab({ scenario: 'success' });
  try {
    // Server contract ---------------------------------------------------------------------
    assert.match(mock.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(mock.port > 0);
    assert.equal(mock.server.listening, true);
    assert.equal(mock.getScenario(), 'success');
    assert.equal(typeof mock.close, 'function');
    assert.equal(typeof mock.tick, 'function');

    // GET /users/sign_in: CSRF meta + hidden input + HttpOnly session cookie ---------------
    const signIn = await fetchSignInPage(mock.url);
    assert.equal(signIn.res.status, 200);
    assert.match(signIn.res.headers.get('content-type') ?? '', /text\/html/);
    assert.ok(signIn.metaToken, 'meta csrf-token should be present');
    assert.ok(signIn.hiddenToken, 'hidden authenticity_token should be present');
    assert.equal(signIn.hiddenToken, signIn.metaToken);
    assert.match(signIn.rawSetCookie, /^_gitlab_session=[^;]+/);
    assert.match(signIn.rawSetCookie, /HttpOnly/i);
    assert.match(signIn.rawSetCookie, /Path=\//i);
    assert.ok(signIn.cookie, 'session cookie should be usable');

    // POST with bad credentials: 200 + visible error, no redirect --------------------------
    const badLogin = await postLogin(mock.url, { password: 'wrong', csrf: signIn.metaToken, cookie: signIn.cookie });
    assert.equal(badLogin.status, 200);
    assert.match(await badLogin.text(), /Invalid Login or password/);

    // POST with good credentials: 302 -> / and a session cookie ----------------------------
    const goodLogin = await postLogin(mock.url, { csrf: signIn.metaToken, cookie: signIn.cookie });
    assert.equal(goodLogin.status, 302);
    assert.equal(goodLogin.headers.get('location'), '/');
    const authenticatedCookie = sessionCookie(goodLogin);
    assert.match(authenticatedCookie, /^_gitlab_session=/);

    // API auth via the session cookie ------------------------------------------------------
    const sessionUser = await api(mock.url, '/api/v4/user', { token: null, cookie: authenticatedCookie });
    assert.equal(sessionUser.status, 200);
    assert.equal(sessionUser.json.id, 1);
    assert.equal(sessionUser.json.username, 'dev');
    assert.equal(sessionUser.json.name, 'Dev User');
    assert.match(sessionUser.json.web_url, /^http:\/\/127\.0\.0\.1:\d+\/dev$/);

    // Unauthenticated API request ----------------------------------------------------------
    const unauthorized = await api(mock.url, '/api/v4/user', { token: null });
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(unauthorized.json, { message: '401 Unauthorized' });

    // Project lookup: URL-encoded path, numeric id and PAT --------------------------------
    const byPath = await api(mock.url, '/api/v4/projects/group%2Fdemo');
    assert.equal(byPath.status, 200);
    assert.equal(byPath.json.id, 42);
    assert.equal(byPath.json.path_with_namespace, 'group/demo');
    assert.equal(byPath.json.name, 'demo');
    assert.equal(byPath.json.default_branch, 'main');
    assert.equal(byPath.json.avatar_url, null);
    assert.match(byPath.json.web_url, /^http:\/\/127\.0\.0\.1:\d+\/group\/demo$/);

    const byId = await api(mock.url, '/api/v4/projects/42', { token: null, cookie: authenticatedCookie });
    assert.equal(byId.status, 200);
    assert.equal(byId.json.id, 42);

    const badToken = await api(mock.url, '/api/v4/user', { token: 'not-a-real-token' });
    assert.equal(badToken.status, 401);

    // Create an MR; a pipeline must be created and attached automatically ------------------
    const mrResponse = await createMergeRequest(mock);
    assert.equal(mrResponse.status, 201);
    const mr = mrResponse.json;
    assert.equal(mr.iid, 1);
    assert.equal(mr.state, 'opened');
    assert.equal(mr.source_branch, 'dsh/flow-demo');
    assert.equal(mr.target_branch, 'main');
    assert.equal(mr.detailed_merge_status, 'mergeable');
    assert.equal(mr.has_conflicts, false);
    assert.ok(mr.sha, 'MR should carry a head sha');
    assert.ok(mr.pipeline, 'MR creation should auto-create a pipeline');
    assert.ok(mr.head_pipeline, 'MR should expose head_pipeline');
    assert.equal(mr.pipeline.id, mr.head_pipeline.id);
    assert.equal(mr.pipeline.status, 'running');
    assert.equal(mr.head_pipeline.ref, 'dsh/flow-demo');

    // Tick deterministically to success ---------------------------------------------------
    const pipelineId = mr.pipeline.id;
    let pipeline = mock.state.getPipeline(pipelineId);
    assert.equal(pipeline.status, 'running');
    const ticksBefore = mock.state.tickCount;
    pipeline = tickUntilTerminal(mock, pipelineId);
    assert.equal(pipeline.status, 'success');
    assert.ok(mock.state.tickCount - ticksBefore >= 3, 'pipeline should require several deterministic ticks');
    assert.match(pipeline.finished_at, /^\d{4}-\d{2}-\d{2}T/);

    // Jobs list: fixed stage layout with artifacts on the build job ------------------------
    const jobs = await fetchPipelineJobs(mock, pipelineId);
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map((job) => job.name), ['functional-test', 'full-test', 'build']);
    assert.deepEqual(jobs.map((job) => job.stage), ['functional', 'functional', 'build']);
    for (const job of jobs) {
      assert.equal(job.status, 'success');
      assert.equal(job.manual, false);
      assert.equal(job.when, 'on_success');
      assert.equal(job.allow_failure, false);
      assert.equal(typeof job.duration, 'number');
      assert.equal(typeof job.queued_duration, 'number');
      assert.match(job.started_at, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(job.finished_at, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(job.web_url, /\/group\/demo\/-\/jobs\/\d+$/);
      assert.match(job.commit.id, /^[0-9a-f]{40}$/);
      assert.equal(job.commit.short_id, job.commit.id.slice(0, 8));
      assert.equal(typeof job.commit.title, 'string');
      assert.equal(job.tag, false);
    }
    const buildJob = jobs.find((job) => job.name === 'build');
    assert.ok(buildJob.artifacts.length >= 2, 'build job should expose artifacts');
    for (const artifact of buildJob.artifacts) {
      assert.equal(typeof artifact.file_type, 'string');
      assert.equal(typeof artifact.size, 'number');
      assert.equal(typeof artifact.filename, 'string');
      assert.equal(typeof artifact.file_format, 'string');
    }
    assert.deepEqual(
      { filename: buildJob.artifacts_file.filename, hasSize: buildJob.artifacts_file.size > 0 },
      { filename: 'artifacts.zip', hasSize: true },
    );

    // Pipeline detail ----------------------------------------------------------------------
    const pipelineDetail = await api(mock.url, `/api/v4/projects/42/pipelines/${pipelineId}`);
    assert.equal(pipelineDetail.status, 200);
    assert.equal(pipelineDetail.json.status, 'success');
    assert.equal(pipelineDetail.json.id, pipelineId);
    assert.match(pipelineDetail.json.web_url, /\/group\/demo\/-\/pipelines\/\d+$/);
    assert.equal(typeof pipelineDetail.json.source, 'string');
    assert.match(pipelineDetail.json.created_at, /^\d{4}-\d{2}-\d{2}T/);

    // Job trace: text/plain with ANSI codes and multiple lines ----------------------------
    const trace = await api(mock.url, `/api/v4/projects/42/jobs/${buildJob.id}/trace`);
    assert.equal(trace.status, 200);
    assert.match(trace.headers.get('content-type') ?? '', /text\/plain/);
    assert.ok(trace.text.includes('\x1b['), 'trace should contain ANSI colour codes');
    assert.ok(trace.text.split('\n').length > 3, 'trace should be multi-line');
    assert.match(trace.text, /Job succeeded/);

    // Artifact archive: real ZIP bytes + content-disposition ------------------------------
    const archive = await fetch(`${mock.url}/api/v4/projects/42/jobs/${buildJob.id}/artifacts`, {
      headers: { 'PRIVATE-TOKEN': PAT },
    });
    assert.equal(archive.status, 200);
    assert.match(archive.headers.get('content-type') ?? '', /application\/zip/);
    assert.match(
      archive.headers.get('content-disposition') ?? '',
      /attachment; filename="artifacts\.zip"/,
    );
    const archiveBytes = Buffer.from(await archive.arrayBuffer());
    assert.ok(archiveBytes.length > 100);
    assert.equal(archiveBytes.subarray(0, 4).toString('hex'), '504b0304', 'should start with a ZIP local header');
    assert.ok(archiveBytes.includes(Buffer.from('PK\x05\x06', 'latin1')), 'should contain a ZIP end-of-central-directory record');

    // Artifact file: application/octet-stream-ish content-disposition ---------------------
    const artifactFile = await api(mock.url, `/api/v4/projects/42/jobs/${buildJob.id}/artifacts/build%2Finfo.txt`);
    assert.equal(artifactFile.status, 200);
    assert.match(
      artifactFile.headers.get('content-disposition') ?? '',
      /attachment; filename="info\.txt"/,
    );
    assert.match(artifactFile.text, new RegExp(`job ${buildJob.id}`));

    // MR read includes pipeline + head_pipeline; list filters by state/source_branch -------
    const mrDetail = await api(mock.url, `/api/v4/projects/42/merge_requests/${mr.iid}`);
    assert.equal(mrDetail.status, 200);
    assert.equal(mrDetail.json.pipeline.id, pipelineId);
    assert.equal(mrDetail.json.pipeline.status, 'success');
    assert.equal(mrDetail.json.head_pipeline.id, pipelineId);
    assert.equal(mrDetail.json.head_pipeline.sha, mrDetail.json.sha);

    const mrList = await api(mock.url, '/api/v4/projects/42/merge_requests?state=opened&source_branch=dsh%2Fflow-demo');
    assert.equal(mrList.status, 200);
    assert.equal(mrList.json.length, 1);
    assert.equal(mrList.json[0].iid, mr.iid);

    const mrPipelines = await api(mock.url, `/api/v4/projects/42/merge_requests/${mr.iid}/pipelines`);
    assert.equal(mrPipelines.status, 200);
    assert.equal(mrPipelines.json.length, 1);
    assert.equal(mrPipelines.json[0].id, pipelineId);

    // Merge with matching sha -------------------------------------------------------------
    const merged = await api(mock.url, `/api/v4/projects/42/merge_requests/${mr.iid}/merge`, {
      method: 'PUT',
      body: { sha: mr.sha },
    });
    assert.equal(merged.status, 200);
    assert.equal(merged.json.state, 'merged');
    assert.match(merged.json.merged_at, /^\d{4}-\d{2}-\d{2}T/);

    // A merged MR can no longer be merged => 405 with the GitLab message array ------------
    const mergeAgain = await api(mock.url, `/api/v4/projects/42/merge_requests/${mr.iid}/merge`, {
      method: 'PUT',
      body: { sha: mr.sha },
    });
    assert.equal(mergeAgain.status, 405);
    assert.deepEqual(mergeAgain.json, { message: ['405 Method Not Allowed'] });

    const mergedList = await api(mock.url, '/api/v4/projects/42/merge_requests?state=opened');
    assert.equal(mergedList.json.length, 0);

    // Request log + counters --------------------------------------------------------------
    const requests = mock.state.requests;
    assert.ok(requests.length > 15);
    for (const request of requests) {
      assert.ok(['GET', 'POST', 'PUT'].includes(request.method));
      assert.equal(typeof request.path, 'string');
      assert.equal(typeof request.query, 'object');
      assert.match(request.at, /^\d{4}-\d{2}-\d{2}T/);
    }

    assert.equal(mock.state.requestsFor({ method: 'GET', path: '/users/sign_in' }).length, 1);
    const loginPosts = mock.state.requestsFor({ method: 'POST', path: '/users/sign_in' });
    assert.equal(loginPosts.length, 2);
    assert.equal(loginPosts[0].body['user[login]'], 'dev');
    assert.ok(loginPosts[0].body.authenticity_token);

    assert.equal(
      mock.state.requestsFor({ method: 'GET', path: '/api/v4/user', authMode: 'session' }).length,
      1,
    );
    assert.equal(
      mock.state.requestsFor({ method: 'GET', path: '/api/v4/projects/group%2Fdemo', authMode: 'private-token' }).length,
      1,
      'encoded project path should be recorded on the request log',
    );
    const unauthorizedEntry = mock.state.requestsFor({ method: 'GET', path: '/api/v4/user', authMode: 'none' });
    assert.equal(unauthorizedEntry.length, 1);
    assert.equal(unauthorizedEntry[0].status, 401);

    const jobListRequests = mock.state.requestsFor({
      method: 'GET',
      pathIncludes: '/jobs',
      query: { per_page: '100' },
    });
    assert.ok(jobListRequests.length >= 1);
    const mrCreateRequests = mock.state.requestsFor({ method: 'POST', path: '/api/v4/projects/42/merge_requests' });
    assert.equal(mrCreateRequests.length, 1);
    assert.equal(mrCreateRequests[0].body.source_branch, 'dsh/flow-demo');

    assert.equal(mock.state.counters.requests, requests.length);
    assert.equal(mock.state.counters.unauthorized, 2);
    assert.equal(mock.state.counters.logins, 1);
    assert.equal(mock.state.counters.loginFailures, 1);
    assert.equal(mock.state.counters.pipelinesCreated, 1);
    assert.equal(mock.state.counters.mergeRequestsCreated, 1);
    assert.equal(mock.state.counters.merges, 1);
    assert.equal(mock.state.counters.rejectedMerges, 1);
    assert.equal(mock.state.counters.artifactsDownloaded, 2);
    assert.equal(mock.state.errors.length, 0);
  } finally {
    await mock.close();
  }
  assert.equal(mock.server.listening, false);
  await mock.close(); // close is idempotent
});

// --- scenario: test-fail + recovery through setScenario + retry -------------------------------

test('mock GitLab: test-fail scenario fails the first pipeline, then retry succeeds after setScenario', async () => {
  const mock = await startMockGitLab({ scenario: 'test-fail' });
  try {
    const mrResponse = await createMergeRequest(mock, { source_branch: 'dsh/flow-test-fail' });
    assert.equal(mrResponse.status, 201);
    const pipelineId = mrResponse.json.pipeline.id;

    const failedPipeline = tickUntilTerminal(mock, pipelineId);
    assert.equal(failedPipeline.status, 'failed');

    const jobs = await fetchPipelineJobs(mock, pipelineId);
    assert.deepEqual(
      jobs.map((job) => [job.name, job.status]),
      [
        ['functional-test', 'failed'],
        ['full-test', 'skipped'],
        ['build', 'skipped'],
      ],
    );

    // "The developer fixed the code": switch the scenario and retry the pipeline.
    mock.state.setScenario('success');
    mock.state.retryPipeline(pipelineId);
    const retried = tickUntilTerminal(mock, pipelineId);
    assert.equal(retried.status, 'success');
    const retriedJobs = await fetchPipelineJobs(mock, pipelineId);
    assert.deepEqual(retriedJobs.map((job) => job.status), ['success', 'success', 'success']);
    assert.ok(retriedJobs.find((job) => job.name === 'build').artifacts.length >= 1);

    // The trace of the previously failed job now reports success (status-driven trace).
    const failedJob = retriedJobs.find((job) => job.name === 'functional-test');
    const trace = await api(mock.url, `/api/v4/projects/42/jobs/${failedJob.id}/trace`);
    assert.match(trace.text, /Job succeeded/);
    assert.ok(trace.text.includes('\x1b['));
  } finally {
    await mock.close();
  }
});

// --- scenario: flaky (first MR pipeline fails, pipeline from the second push succeeds) -------

test('mock GitLab: flaky scenario fails the first MR pipeline, second push pipeline succeeds', async () => {
  const mock = await startMockGitLab({ scenario: 'flaky' });
  try {
    const created = await createMergeRequest(mock, { source_branch: 'dsh/flow-flaky' });
    assert.equal(created.status, 201);
    const firstPipelineId = created.json.pipeline.id;
    const firstPipeline = tickUntilTerminal(mock, firstPipelineId);
    assert.equal(firstPipeline.status, 'failed');

    // Simulate a second push (new commit + new pipeline for the open MR).
    const pushedPipelines = mock.state.push();
    assert.equal(pushedPipelines.length, 1);
    const secondPipeline = pushedPipelines[0];
    assert.notEqual(secondPipeline.id, firstPipelineId);

    const succeeded = tickUntilTerminal(mock, secondPipeline.id);
    assert.equal(succeeded.status, 'success');

    const mr = await api(mock.url, `/api/v4/projects/42/merge_requests/${created.json.iid}`);
    assert.equal(mr.status, 200);
    assert.equal(mr.json.head_pipeline.id, secondPipeline.id);
    assert.equal(mr.json.head_pipeline.status, 'success');
    assert.equal(mr.json.sha, secondPipeline.sha);
    assert.notEqual(mr.json.sha, created.json.sha);

    const pipelines = await api(mock.url, `/api/v4/projects/42/merge_requests/${created.json.iid}/pipelines`);
    assert.equal(pipelines.json.length, 2);
    assert.deepEqual(pipelines.json.map((pipeline) => pipeline.id), [firstPipelineId, secondPipeline.id]);
    assert.equal(mock.state.getScenario(), 'flaky');
  } finally {
    await mock.close();
  }
});

// --- scenario: manual-build (build job waits for play) ----------------------------------------

test('mock GitLab: manual-build scenario exposes a manual build job that runs after POST play', async () => {
  const mock = await startMockGitLab({ scenario: 'manual-build' });
  try {
    const created = await createMergeRequest(mock, { source_branch: 'dsh/flow-manual' });
    const pipelineId = created.json.pipeline.id;
    const manualPipeline = tickUntilStatus(mock, pipelineId, 'manual');
    assert.equal(manualPipeline.status, 'manual');

    let jobs = await fetchPipelineJobs(mock, pipelineId);
    assert.deepEqual(jobs.map((job) => [job.name, job.status]), [
      ['functional-test', 'success'],
      ['full-test', 'success'],
      ['build', 'manual'],
    ]);
    const buildJob = jobs.find((job) => job.name === 'build');
    assert.equal(buildJob.manual, true);
    assert.equal(buildJob.when, 'manual');

    // Ticking while the pipeline is manual does nothing.
    const ticksBefore = mock.state.tickCount;
    assert.equal(mock.state.tick(), 0);
    assert.equal(mock.state.tickCount, ticksBefore + 1);

    const played = await api(mock.url, `/api/v4/projects/42/jobs/${buildJob.id}/play`, { method: 'POST' });
    assert.equal(played.status, 200);
    assert.equal(played.json.status, 'running');

    const finished = tickUntilTerminal(mock, pipelineId);
    assert.equal(finished.status, 'success');
    jobs = await fetchPipelineJobs(mock, pipelineId);
    assert.equal(jobs.find((job) => job.name === 'build').status, 'success');
    assert.ok(jobs.find((job) => job.name === 'build').artifacts.length >= 1);

    // Playing a non-manual job is rejected.
    const functionalJob = jobs.find((job) => job.name === 'functional-test');
    const badPlay = await api(mock.url, `/api/v4/projects/42/jobs/${functionalJob.id}/play`, { method: 'POST' });
    assert.equal(badPlay.status, 400);
  } finally {
    await mock.close();
  }
});

// --- scenarios: merge-conflict + no-pipeline --------------------------------------------------

test('mock GitLab: merge-conflict MR rejects merge, no-pipeline MR can attach a pipeline later', async () => {
  const conflict = await startMockGitLab({ scenario: 'merge-conflict' });
  try {
    const created = await createMergeRequest(conflict, { source_branch: 'dsh/flow-conflict' });
    assert.equal(created.status, 201);
    assert.equal(created.json.detailed_merge_status, 'conflict');
    assert.equal(created.json.has_conflicts, true);

    const mergeAttempt = await api(conflict.url, `/api/v4/projects/42/merge_requests/${created.json.iid}/merge`, {
      method: 'PUT',
      body: { sha: created.json.sha },
    });
    assert.equal(mergeAttempt.status, 405);
    assert.deepEqual(mergeAttempt.json, { message: ['405 Method Not Allowed'] });

    const stillOpen = await api(conflict.url, `/api/v4/projects/42/merge_requests/${created.json.iid}`);
    assert.equal(stillOpen.json.state, 'opened');
    assert.equal(conflict.state.counters.rejectedMerges, 1);
  } finally {
    await conflict.close();
  }

  const noPipeline = await startMockGitLab({ scenario: 'no-pipeline' });
  try {
    const created = await createMergeRequest(noPipeline, { source_branch: 'dsh/flow-nopipe' });
    assert.equal(created.status, 201);
    assert.equal(created.json.pipeline, null);
    assert.equal(created.json.head_pipeline, null);

    const pipelinesBefore = await api(noPipeline.url, `/api/v4/projects/42/merge_requests/${created.json.iid}/pipelines`);
    assert.deepEqual(pipelinesBefore.json, []);

    // Simulate the pipeline appearing after the initial 120s Host polling window.
    const attached = noPipeline.state.attachPipeline(created.json.iid);
    const done = tickUntilTerminal(noPipeline, attached.id);
    assert.equal(done.status, 'success');

    const detail = await api(noPipeline.url, `/api/v4/projects/42/merge_requests/${created.json.iid}`);
    assert.equal(detail.json.pipeline.id, attached.id);
    assert.equal(detail.json.head_pipeline.status, 'success');
  } finally {
    await noPipeline.close();
  }
});

// --- tickOnRead, Bearer token, reset ---------------------------------------------------------

test('mock GitLab: tickOnRead advances on GET, Bearer token works, reset clears everything', async () => {
  const mock = await startMockGitLab({ scenario: 'success', tickOnRead: true });
  try {
    const created = await createMergeRequest(mock, { source_branch: 'dsh/flow-tickread' });
    assert.equal(created.status, 201);
    const pipelineId = created.json.pipeline.id;

    // No explicit state.tick(): each GET of the MR advances the pipeline one transition.
    let mr = created.json;
    for (let i = 0; i < 30 && mr.head_pipeline.status !== 'success'; i += 1) {
      const response = await api(mock.url, `/api/v4/projects/42/merge_requests/${created.json.iid}`);
      mr = response.json;
    }
    assert.equal(mr.head_pipeline.status, 'success');
    assert.ok(mock.state.tickCount >= 3, 'tickOnRead should have advanced the state machine');

    // Authorization: Bearer <pat> is accepted in addition to PRIVATE-TOKEN.
    const bearer = await fetch(`${mock.url}/api/v4/user`, {
      headers: { authorization: `Bearer ${PAT}` },
    });
    assert.equal(bearer.status, 200);
    assert.equal((await bearer.json()).username, 'dev');

    // reset() wipes request history, sessions and resources but keeps the server running.
    mock.reset();
    assert.equal(mock.state.requests.length, 0);
    assert.equal(mock.state.pipelines.length, 0);
    assert.equal(mock.state.mergeRequests.length, 0);
    assert.equal(mock.state.getScenario(), 'success');

    const staleSession = await api(mock.url, '/api/v4/user', { token: null, cookie: 'invalid-session' });
    assert.equal(staleSession.status, 401);
    assert.equal(mock.state.requests.length, 1);
    assert.equal(mock.state.counters.requests, 1);
    assert.equal(mock.state.counters.unauthorized, 1);

    // The PAT keeps working after reset.
    const stillAuthorized = await api(mock.url, '/api/v4/user');
    assert.equal(stillAuthorized.status, 200);
    assert.equal(stillAuthorized.json.username, 'dev');
  } finally {
    await mock.close();
  }
});
