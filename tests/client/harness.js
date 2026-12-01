'use strict'

/**
 * Client contract harness for client.js.
 *
 * Stubs window.__ModuleLoader__, a minimal require('react'), and a fake Host
 * context, then proves the module factory + apply() register the sidebar entry,
 * the keyed main panel, and both locale dictionaries. Also renders the panel
 * for every stored state with the stub React to catch immediate crashes.
 *
 * Run: node tests/client/harness.js
 */

const fs = require('node:fs')
const path = require('node:path')

const CLIENT_PATH = path.resolve(__dirname, '..', '..', 'client.js')
const fakeReact = require('./fake-react.js')

const results = []
function check(name, condition, details) {
  results.push({ name: name, ok: !!condition, details: details })
  const suffix = details === undefined ? '' : ' -> ' + details
  console.log((condition ? '[PASS] ' : '[FAIL] ') + name + suffix)
  if (!condition) {
    const failure = new Error('assertion failed: ' + name)
    failure.assertion = true
    throw failure
  }
}

// --- Module loading ---------------------------------------------------------
const source = fs.readFileSync(CLIENT_PATH, 'utf8')
let loadedModule = null
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      loadedModule = definition
    },
  },
}

require(CLIENT_PATH)

check('window.__ModuleLoader__.load was called once', loadedModule !== null)
check('module id is dsh-gitlab-flow', loadedModule && loadedModule.id === 'dsh-gitlab-flow', loadedModule && loadedModule.id)
check('module exposes factory(require)', loadedModule && typeof loadedModule.factory === 'function')

const requireCalls = []
const moduleResult = loadedModule.factory(function (spec) {
  requireCalls.push(spec)
  if (spec === 'react') return fakeReact
  throw new Error('unexpected require: ' + spec)
})
check('factory only requires react', JSON.stringify(requireCalls) === JSON.stringify(['react']), JSON.stringify(requireCalls))
check('factory returns { inject, apply }', moduleResult && typeof moduleResult.apply === 'function' && Array.isArray(moduleResult.inject))
check(
  'inject lists slots and locale',
  moduleResult.inject.length === 2 && moduleResult.inject.indexOf('slots') !== -1 && moduleResult.inject.indexOf('locale') !== -1,
  JSON.stringify(moduleResult.inject),
)

// --- Fake Host context ------------------------------------------------------
const registrations = []
const injected = []
const localeCalls = []
const effects = []
const fakeCtx = {
  effect(callback, label) {
    const dispose = callback()
    effects.push({ label: label, dispose: dispose })
    return dispose
  },
  locale: {
    register(ns, dicts) {
      localeCalls.push({ ns: ns, dicts: dicts })
      return function () {}
    },
    bind(ns) {
      return function (key) {
        return '[' + ns + ':' + key + ']'
      }
    },
  },
  slots: {
    inject(name, callback) {
      injected.push(name)
      return callback()
    },
    register(spec, component) {
      registrations.push({ spec: spec, component: component })
      return function () {}
    },
  },
}
moduleResult.apply(fakeCtx)

check('apply injects exactly the two slots', JSON.stringify(injected) === JSON.stringify(['main', 'sidebar.panellist']), JSON.stringify(injected))
check('apply registers exactly two components', registrations.length === 2, String(registrations.length))

const mainRegistration = registrations.filter(function (entry) { return entry.spec.name === 'main' })[0]
const sidebarRegistration = registrations.filter(function (entry) { return entry.spec.name === 'sidebar.panellist' })[0]

check('main registration exists with key gitlab-flow', !!mainRegistration && mainRegistration.spec.key === 'gitlab-flow', mainRegistration && mainRegistration.spec.key)
check('main registration carries locale namespace', !!mainRegistration && mainRegistration.spec.locale === 'gitlabFlow')
check('main component is a function', !!mainRegistration && typeof mainRegistration.component === 'function')
check('sidebar.panellist registration exists with id gitlab-flow', !!sidebarRegistration && sidebarRegistration.spec.id === 'gitlab-flow', sidebarRegistration && sidebarRegistration.spec.id)
check('sidebar.panellist order is 10', !!sidebarRegistration && sidebarRegistration.spec.order === 10, sidebarRegistration && sidebarRegistration.spec.order)
check('sidebar.panellist label is a function', !!sidebarRegistration && typeof sidebarRegistration.spec.label === 'function')
check(
  'sidebar.panellist label resolves the dictionary key',
  !!sidebarRegistration && sidebarRegistration.spec.label() === '[gitlabFlow:sidebar.label]',
  sidebarRegistration && sidebarRegistration.spec.label(),
)
check('sidebar icon component is a function', !!sidebarRegistration && typeof sidebarRegistration.component === 'function')

check('one locale.register call', localeCalls.length === 1, String(localeCalls.length))
const localeCall = localeCalls[0]
check('locale namespace is gitlabFlow', !!localeCall && localeCall.ns === 'gitlabFlow', localeCall && localeCall.ns)
const zh = localeCall && localeCall.dicts && localeCall.dicts.zh
const en = localeCall && localeCall.dicts && localeCall.dicts.en
check('dictionaries registered for zh and en', !!zh && !!en)
check('dictionary registration is owned by an effect', effects.length >= 1 && effects[0].label === 'gitlab-flow: dictionaries', effects.map(function (entry) { return entry.label }).join(', '))

const zhKeys = Object.keys(zh)
const enKeys = Object.keys(en)
const dictionaryKeys = new Set(zhKeys)
const missingInEn = zhKeys.filter(function (key) { return !Object.prototype.hasOwnProperty.call(en, key) })
const missingInZh = enKeys.filter(function (key) { return !Object.prototype.hasOwnProperty.call(zh, key) })
const emptyValues = zhKeys.filter(function (key) {
  return typeof zh[key] !== 'string' || zh[key].length === 0 || typeof en[key] !== 'string' || en[key].length === 0
})
check('zh/en dictionaries have identical key sets', missingInEn.length === 0 && missingInZh.length === 0, 'zh=' + zhKeys.length + ' en=' + enKeys.length + ' missingInEn=' + JSON.stringify(missingInEn) + ' missingInZh=' + JSON.stringify(missingInZh))
check('no dictionary value is empty', emptyValues.length === 0, JSON.stringify(emptyValues))
check('dictionary is non-trivial', zhKeys.length >= 150, String(zhKeys.length))

// --- Source-level checks ----------------------------------------------------
const hexColors = source.match(/#[0-9a-fA-F]{3,8}\b/g) || []
const allowedHex = ['#E24329', '#FC6D26', '#FCA326']
const unexpectedHex = hexColors.filter(function (color) { return allowedHex.indexOf(color) === -1 })
check('no hex colors outside the GitLab brand mark', unexpectedHex.length === 0, JSON.stringify(Array.from(new Set(unexpectedHex))))
check('page carries the frame top clearance', source.indexOf('padding-top: var(--dsh-frame-top-clearance, 48px)') !== -1)
check('source has no document.body writes', source.indexOf('document.body') === -1)
check('source has no JSX angle-bracket markup', !/React\.createElement\(\s*['"][a-zA-Z]/.test(source) && source.indexOf('<div') === -1)

// Referenced translation keys: every dotted single-quoted literal after the
// dictionary tables must exist in both dictionaries.
const afterDictionaries = source.slice(source.indexOf('const CSS = `'))
const dottedLiteral = /'([a-z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_-]+)+)'/g
const referencedKeys = new Set()
let match = dottedLiteral.exec(afterDictionaries)
while (match !== null) {
  referencedKeys.add(match[1])
  match = dottedLiteral.exec(afterDictionaries)
}
const SLOT_NAMES = new Set(['sidebar.panellist'])
const unknownKeys = Array.from(referencedKeys).filter(function (key) {
  return !dictionaryKeys.has(key) && !SLOT_NAMES.has(key)
})
check('every referenced translation key exists in both dictionaries', unknownKeys.length === 0, JSON.stringify(unknownKeys))
const unusedKeys = zhKeys.filter(function (key) { return !referencedKeys.has(key) })
console.log('[INFO] dictionary keys: ' + zhKeys.length + ' (zh) / ' + enKeys.length + ' (en), referenced: ' + referencedKeys.size + ', unused: ' + JSON.stringify(unusedKeys))

// t('literal') calls must all resolve through the dictionaries.
const tCall = /(?:^|[^A-Za-z0-9_$.])t\('([^']+)'/g
const tCallKeys = new Set()
let tMatch = tCall.exec(afterDictionaries)
while (tMatch !== null) {
  tCallKeys.add(tMatch[1])
  tMatch = tCall.exec(afterDictionaries)
}
const unknownTCalls = Array.from(tCallKeys).filter(function (key) { return !dictionaryKeys.has(key) })
check('every t() literal exists in both dictionaries', unknownTCalls.length === 0, JSON.stringify(unknownTCalls))

// Chinese copy must live only in the ZH dictionary: every line containing CJK
// characters has to be a dictionary entry line.
const cjkLines = source.split('\n').filter(function (line) { return /[\u4e00-\u9fff]/.test(line) })
const badCjkLines = cjkLines.filter(function (line) { return !/^\s*'[^']+':\s*'[^']*',?\s*$/.test(line) })
check('Chinese copy appears only in dictionary entries', badCjkLines.length === 0, JSON.stringify(badCjkLines.slice(0, 3)))

// --- Stub renderer ----------------------------------------------------------
function walk(node, budget, depth) {
  if (node === null || node === undefined || node === false || node === true) return
  if (depth > 100) throw new Error('render depth exceeded')
  budget.count += 1
  if (budget.count > 30000) throw new Error('render node budget exceeded')
  if (Array.isArray(node)) {
    node.forEach(function (child) { walk(child, budget, depth + 1) })
    return
  }
  if (typeof node === 'string' || typeof node === 'number') return
  if (typeof node !== 'object') return
  if (typeof node.type === 'function') {
    const rendered = node.type(node.props || {})
    walk(rendered, budget, depth + 1)
    return
  }
  walk(node.props ? node.props.children : undefined, budget, depth + 1)
}

const GitLabPanel = mainRegistration.component
const GitLabIcon = sidebarRegistration.component

const iconElement = GitLabIcon({ size: 16, active: true })
check('icon renders a square svg at the requested size', iconElement && iconElement.type === 'svg' && iconElement.props.width === 16 && iconElement.props.height === 16, JSON.stringify(iconElement && iconElement.type))
check('icon uses the 36x36 tanuki viewBox', iconElement && iconElement.props.viewBox === '0 0 36 36', iconElement && iconElement.props.viewBox)
check('icon draws five flat tanuki shapes', Array.isArray(iconElement.props.children) && iconElement.props.children.length === 5, String(iconElement.props.children && iconElement.props.children.length))
check(
  'icon uses only brand colors and no text',
  iconElement.props.children.every(function (shape) { return typeof shape.props.d === 'string' && allowedHex.indexOf(shape.props.fill) !== -1 }),
)

const fullSnapshot = {
  version: 1,
  connection: {
    baseUrl: 'https://gitlab.example.com',
    username: 'alice',
    authMode: 'token',
    projectPath: 'group/project',
    projectId: 42,
    projectName: 'project',
    webUrl: 'https://gitlab.example.com/group/project',
    defaultBranch: 'main',
    avatarUrl: null,
  },
  project: {
    id: 42,
    pathWithNamespace: 'group/project',
    name: 'project',
    webUrl: 'https://gitlab.example.com/group/project',
    defaultBranch: 'main',
  },
  config: {
    repoPath: 'D:/work/project',
    targetBranch: 'main',
    sourceBranch: '',
    branchPrefix: 'dsh/flow-',
    smokeCommand: 'node --test',
    smokeTimeoutMs: 120000,
    functionalStages: ['functional', 'test'],
    fullStages: ['full', 'integration'],
    buildStage: 'build',
    buildJobName: '',
    autoMerge: true,
    autoPlayBuild: true,
    insecureTls: false,
    pollIntervalMs: 3000,
    ciTimeoutMs: 600000,
    commitMessage: '',
  },
  workflow: {
    state: 'awaiting-fix',
    stage: 'ci-test',
    stages: [
      { id: 'local', label: 'local', status: 'passed', detail: '3 files' },
      { id: 'smoke', label: 'smoke', status: 'passed' },
      { id: 'commit', label: 'commit', status: 'passed' },
      { id: 'push', label: 'push', status: 'passed' },
      { id: 'mr', label: 'mr', status: 'passed' },
      { id: 'ci-test', label: 'ci-test', status: 'failed', detail: 'functional-test' },
      { id: 'build', label: 'build', status: 'pending' },
      { id: 'merge', label: 'merge', status: 'pending' },
      { id: 'done', label: 'done', status: 'pending' },
    ],
    message: 'CI tests failed',
    startedAt: Date.now() - 60000,
    updatedAt: Date.now(),
    runId: 'run-1',
    awaitingFix: { stage: 'ci-test', code: 'test-failed', reason: 'functional-test failed' },
    branch: 'dsh/flow-1',
    commitSha: '0123456789abcdef0123456789abcdef01234567',
    mrIid: 7,
    pipelineId: 99,
    events: [],
  },
  pipeline: {
    id: 99,
    iid: 1,
    status: 'failed',
    source: 'merge_request_event',
    ref: 'dsh/flow-1',
    sha: '0123456789abcdef0123456789abcdef01234567',
    webUrl: 'https://gitlab.example.com/group/project/-/pipelines/99',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stages: [
      {
        name: 'functional',
        status: 'failed',
        jobs: [
          { id: 1, name: 'functional-test', stage: 'functional', status: 'failed', when: 'on_success', manual: false, allowFailure: false, duration: 12.5, queuedDuration: 1, webUrl: 'https://gitlab.example.com/jobs/1', startedAt: null, finishedAt: null, artifacts: [], artifactsFile: null, hasTrace: true },
          { id: 2, name: 'full-test', stage: 'functional', status: 'success', when: 'on_success', manual: false, allowFailure: false, duration: 8, queuedDuration: 1, webUrl: '', startedAt: null, finishedAt: null, artifacts: [], artifactsFile: null, hasTrace: true },
        ],
      },
      {
        name: 'build',
        status: 'success',
        jobs: [
          { id: 3, name: 'build', stage: 'build', status: 'success', when: 'on_success', manual: false, allowFailure: false, duration: 20, queuedDuration: 1, webUrl: '', startedAt: null, finishedAt: null, artifacts: [{ filename: 'report.txt', size: 1024, fileType: 'text/plain', fileFormat: 'txt', expireAt: null }], artifactsFile: { filename: 'artifacts.zip', size: 2048 }, hasTrace: true },
        ],
      },
    ],
    stats: { total: 3, success: 1, failed: 1, running: 0, pending: 0, manual: 0, skipped: 0, canceled: 0 },
  },
  mr: {
    iid: 7,
    title: 'feat: flow',
    state: 'opened',
    detailedMergeStatus: 'mergeable',
    mergeStatus: 'can_be_merged',
    hasConflicts: false,
    webUrl: 'https://gitlab.example.com/group/project/-/merge_requests/7',
    sourceBranch: 'dsh/flow-1',
    targetBranch: 'main',
    sha: '0123456789abcdef0123456789abcdef01234567',
    author: 'alice',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pipeline: { id: 99, status: 'failed', webUrl: '', sha: '0123456789abcdef0123456789abcdef01234567', ref: 'dsh/flow-1' },
  },
  smoke: {
    status: 'passed',
    command: 'node --test',
    startedAt: Date.now() - 30000,
    finishedAt: Date.now() - 10000,
    exitCode: 0,
    durationMs: 12000,
    output: 'ok 1 - test a\nok 2 - test b',
    truncated: false,
  },
  artifacts: [
    { jobId: 3, jobName: 'build', stage: 'build', status: 'success', filename: 'report.txt', size: 1024, fileType: 'text/plain', expireAt: null, webUrl: '' },
  ],
  recentPipelines: [
    { id: 99, status: 'failed', ref: 'dsh/flow-1', sha: '0123456789abcdef', source: 'merge_request_event', webUrl: '', createdAt: new Date().toISOString() },
    { id: 98, status: 'success', ref: 'main', sha: 'abcdef0123456789', source: 'push', webUrl: '', createdAt: new Date().toISOString() },
  ],
  diagnostics: [],
  capabilities: { connected: true, canManageJobs: true, canMerge: true, canStartFlow: true },
}

function withoutKeys(snapshot) {
  const clone = JSON.parse(JSON.stringify(snapshot))
  delete clone.pipeline
  delete clone.mr
  delete clone.recentPipelines
  delete clone.artifacts
  clone.workflow.stages = []
  clone.smoke = { status: 'idle', command: '', startedAt: null, finishedAt: null, exitCode: null, durationMs: null, output: '', truncated: false }
  clone.capabilities = {}
  return clone
}

function renderPanel(label, hooks) {
  fakeReact.__resetHooks(hooks)
  let element
  try {
    element = GitLabPanel({ t: function (key) { return key } })
    const budget = { count: 0 }
    walk(element, budget, 0)
    check('renders without crashing: ' + label, budget.count > 0, budget.count + ' nodes')
  } catch (error) {
    console.error('[FAIL] render threw for ' + label + ': ' + (error && error.stack ? error.stack : error))
    throw error
  }
}

// State overrides are the useState call order of GitLabPanel:
// tab, toast, busy, confirm.pending, snapshot, status, error, refreshing.
renderPanel('loading', ['overview', null, null, null, null, 'loading', null, false])
renderPanel('read error', ['overview', null, null, null, null, 'error', { message: 'boom' }, false])
renderPanel('unauthorized', ['overview', null, null, null, withoutKeys(fullSnapshot), 'unauthorized', null, false])
renderPanel('login gate', ['overview', null, null, null, withoutKeys(fullSnapshot), 'ready', null, false])
renderPanel('overview full', ['overview', null, null, null, fullSnapshot, 'ready', null, false])
renderPanel('overview stale', ['overview', null, null, null, fullSnapshot, 'ready', { message: 'stale read' }, false])
renderPanel('smoke tab', ['smoke', null, null, null, fullSnapshot, 'ready', null, false])
renderPanel('artifacts tab', ['artifacts', null, null, null, fullSnapshot, 'ready', null, false])
renderPanel('merge request tab', ['mr', null, null, null, fullSnapshot, 'ready', null, false])
renderPanel('settings tab', ['settings', null, null, null, fullSnapshot, 'ready', null, false])
renderPanel('overview with running workflow', ['overview', null, null, null, Object.assign({}, fullSnapshot, {
  workflow: Object.assign({}, fullSnapshot.workflow, { state: 'running', awaitingFix: null }),
}), 'ready', null, false])
renderPanel('overview with minimal snapshot', ['overview', null, null, null, {
  version: 1,
  connection: null,
  config: {},
  workflow: { state: 'idle', stages: [] },
  pipeline: null,
  mr: null,
  smoke: { status: 'idle' },
  artifacts: [],
  recentPipelines: [],
  diagnostics: [],
  capabilities: {},
}, 'ready', null, false])

console.log('')
console.log('harness: all ' + results.length + ' checks passed; dictionary keys=' + zhKeys.length + '; registrations=' + registrations.length)
