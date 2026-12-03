window.__ModuleLoader__.load({
  id: 'dsh-gitlab-flow',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback } = React

    const NS = 'gitlabFlow'
    const PANEL_ID = 'gitlab-flow'
    const API = '/api/gitlab-flow'
    const LOG_LINE_LIMIT = 4000
    const POLL_ACTIVE_MS = 3000
    const POLL_IDLE_MS = 12000
    const JOB_LOG_INTERVAL_MS = 2000
    const SMOKE_LOG_INTERVAL_MS = 2000
    const TOAST_CLEAR_MS = 6000
    const CONFIRM_CLEAR_MS = 8000

    /** GitLab statuses whose resources are still expected to change on their own. */
    const ACTIVE_STATUSES = { created: 1, waiting_for_resource: 1, preparing: 1, pending: 1, running: 1 }

    /** Tab ids in display order; labels come from the dictionaries. */
    const TAB_IDS = ['overview', 'smoke', 'artifacts', 'mr', 'settings']

    // ---------------------------------------------------------------------------
    // Dictionaries. Chinese is the primary copy; English mirrors every key.
    // ---------------------------------------------------------------------------
    const ZH = {
      'sidebar.label': 'GitLab 流水线',
      'app.title': 'GitLab 流水线',
      'app.loading': '正在读取状态…',
      'app.errorTitle': '状态读取失败',
      'app.staleHint': '刷新失败，当前显示的是上次读取的数据',
      'header.connectionLine': '{project} · @{username}',
      'header.notConnected': '未连接',
      'header.status.running': '运行中',
      'header.status.awaitingFix': '等待修复',
      'header.status.succeeded': '成功',
      'header.status.failed': '失败',
      'header.status.aborted': '已中止',
      'header.status.idle': '空闲',
      'header.refresh': '刷新状态',
      'header.settings': '打开设置',
      'tabs.label': '页面视图',
      'tab.overview': '概览',
      'tab.smoke': '本地烟测',
      'tab.artifacts': '构建产物',
      'tab.mr': '合并请求',
      'tab.settings': '设置',
      'common.confirm': '确认',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.retry': '重试',
      'common.processing': '处理中…',
      'common.none': '无',
      'common.unknown': '未知',
      'common.openGitLab': '在 GitLab 打开',
      'common.showSecret': '显示密码',
      'common.hideSecret': '隐藏密码',
      'status.idle': '空闲',
      'status.running': '运行中',
      'status.pending': '等待中',
      'status.created': '已创建',
      'status.preparing': '准备中',
      'status.waiting_for_resource': '等待资源',
      'status.success': '成功',
      'status.succeeded': '成功',
      'status.failed': '失败',
      'status.canceled': '已取消',
      'status.skipped': '已跳过',
      'status.manual': '手动',
      'status.scheduled': '已计划',
      'status.passed': '通过',
      'status.aborted': '已中止',
      'status.awaiting-fix': '等待修复',
      'status.unknown': '未知状态',
      'toast.done': '操作完成',
      'duration.seconds': '{value} 秒',
      'duration.minutes': '{minutes} 分 {seconds} 秒',
      'size.bytes': 'B',
      'size.kb': 'KB',
      'size.mb': 'MB',
      'size.gb': 'GB',
      'error.repoUrlRequired': '请填写 GitLab 仓库地址',
      'error.usernameRequired': '请填写用户名',
      'error.credentialRequired': '请填写密码或访问令牌',
      'error.credentialsRejected': '用户名或密码不正确',
      'error.repoPathRequired': '请先在设置里填写本地仓库路径',
      'error.smokeRequired': '请先在设置里填写烟测命令',
      'error.unknown': '操作失败，请稍后重试',
      'error.withHint': '{hint}：{message}',
      'error.authFailed': '认证失败，请检查凭据',
      'error.unauthorized': '页面验证已失效',
      'error.notFound': '未找到 GitLab 资源',
      'error.conflict': '存在合并冲突，请先解决冲突',
      'error.timeout': '操作超时，请稍后重试',
      'error.network': '无法连接 Host，请检查网络',
      'error.invalidInput': '输入不合法，请检查后重试',
      'error.notLoggedIn': '请先在设置里连接 GitLab',
      'error.passwordLoginFailed': '密码登录失败，请检查账号或改用个人访问令牌',
      'error.twoFactorRequired': '该账号启用了两步验证，请改用个人访问令牌',
      'error.signInPageFailed': '无法读取 GitLab 登录页，请检查服务地址',
      'error.gitlabUnreachable': '无法连接 GitLab，请检查网络或服务地址',
      'error.buildNotReady': '构建尚未成功，暂不能合并',
      'error.originMismatch': '本地仓库 origin 与登录的 GitLab 项目不一致',
      'error.noNewCommit': '没有检测到新的提交，请先修复代码',
      'error.mergeFailed': '合并失败，请检查合并冲突或审批状态',
      'error.smokeBusy': '本地烟测正在运行，请稍候',
      'auth.lostTitle': '页面已失去 Host 验证',
      'auth.lostBody': '请刷新页面并重新登录 DSH 后再试。',
      'auth.refreshPage': '刷新页面',
      'login.title': '连接 GitLab',
      'login.description': '填写仓库地址和凭据，连接后即可查看流水线、构建产物与合并请求。',
      'login.repoUrl': '仓库地址',
      'login.repoUrlPlaceholder': 'https://gitlab.com/group/project',
      'login.username': '用户名',
      'login.password': '密码',
      'login.token': '访问令牌',
      'login.tokenToggle': '使用访问令牌（可选，推荐 2FA 用户）',
      'login.advanced': '高级：服务地址与项目路径',
      'login.advancedHide': '收起高级选项',
      'login.advancedHint': '仅当 GitLab 挂在相对路径（如 https://host/gitlab）或仓库地址无法推导项目路径时填写。',
      'login.serviceUrl': 'GitLab 服务地址（可选）',
      'login.serviceUrlPlaceholder': 'https://gitlab.example.com 或 https://host/gitlab',
      'login.projectPath': '项目路径（可选）',
      'login.projectPathPlaceholder': 'group/subgroup/project',
      'login.tokenHide': '收起访问令牌',
      'login.insecureTls': '跳过 TLS 证书校验',
      'login.insecureTlsHint': '仅用于使用自签证书的私有部署',
      'login.submit': '连接 GitLab',
      'login.working': '正在连接…',
      'login.success': '已连接 GitLab',
      'action.start': '开始全流程',
      'action.startConfirm': '确认提交并推送？',
      'action.continue': '继续修复并重试',
      'action.continueConfirm': '确认提交并推送？',
      'action.abort': '中止流程',
      'action.abortConfirm': '确认中止流程？',
      'action.restart': '放弃并重新开始',
      'action.restartConfirm': '放弃当前流程状态并重新开始一整套流程？',
      'action.runSmoke': '重新运行本地烟测',
      'action.refresh': '刷新',
      'overview.flowTitle': '流程步骤',
      'overview.noFlow': '还没有流程记录',
      'overview.awaitingTitle': '等待修复',
      'overview.awaitingReason': '原因：{reason}',
      'overview.awaitingStage': '失败步骤：{stage}',
      'overview.awaitingHint': '修复代码后点“继续修复并重试”，插件会自动提交、推送并重新触发 CI；也可以“放弃并重新开始”整条流程。',
      'diagnostics.title': 'GitLab 读取诊断',
      'diagnostics.hint': '最近一次读取出现以下问题，看板数据可能不是最新；请检查网络、凭据或 GitLab 权限。',
      'diagnostics.dismiss': '隐藏诊断',
      'overview.smokeTitle': '本地烟测',
      'overview.smokeViewFull': '查看完整日志',
      'overview.smokeExit': '退出码 {code}',
      'overview.startHint': '在设置里填写本地仓库路径和烟测命令后即可开始全流程',
      'pipeline.title': '流水线',
      'pipeline.emptyTitle': '暂无流水线',
      'pipeline.waitingTitle': '合并请求已创建，正在等待 CI',
      'pipeline.waitingHint': 'GitLab 正在为这个合并请求创建流水线；出现后这里会自动刷新。',
      'pipeline.openMr': '打开合并请求',
      'pipeline.emptyHint': '推送代码并创建合并请求后，这里会显示流水线与阶段。',
      'pipeline.id': '流水线 #{id}',
      'pipeline.meta': '分支 {ref} · 提交 {sha}',
      'pipeline.open': '在 GitLab 打开',
      'pipeline.select': '最近流水线',
      'pipeline.stageCount': '成功 {done}/{total}',
      'pipeline.stageFailed': '失败 {count}',
      'pipeline.retryPipeline': '重试流水线',
      'pipeline.retryPipelineConfirm': '确认重试失败的 Job？',
      'pipeline.noJobs': '该阶段没有 Job',
      'job.log': '日志',
      'job.logUnavailable': '任务尚未开始，暂无可读日志',
      'job.cancel': '取消',
      'job.retry': '重试',
      'job.play': '运行',
      'job.manual': '手动',
      'job.allowedFailure': '允许失败',
      'job.duration': '耗时',
      'job.logTitle': 'Job 日志',
      'job.logEmpty': '暂无日志输出',
      'job.logLoading': '正在加载日志…',
      'job.logTruncated': '日志已截断',
      'job.logError': '日志加载失败',
      'job.stage': '阶段',
      'mr.title': '合并请求',
      'mr.iid': '合并请求 !{iid}',
      'mr.stateLabel': '状态',
      'mr.state.opened': '打开中',
      'mr.state.merged': '已合并',
      'mr.state.closed': '已关闭',
      'mr.state.locked': '已锁定',
      'mr.mergeStatus': '合并状态',
      'mr.conflicts': '存在冲突',
      'mr.noConflicts': '无冲突',
      'mr.headSha': '头提交',
      'mr.open': '在 GitLab 打开',
      'mr.merge': '立即合并',
      'mr.mergeConfirm': '确认合并该请求？',
      'mr.autoMerge': '构建成功后自动合并',
      'mr.autoMergeOff': '自动合并已关闭；构建成功后可在本页手动合并',
      'mr.mergeDisabled': '构建通过且无冲突后才能合并',
      'mr.updated': '更新于 {time}',
      'mr.author': '作者',
      'mr.pipeline': '流水线',
      'mr.branches': '{source} → {target}',
      'mr.noneTitle': '还没有合并请求',
      'mr.noneHint': '推送并创建合并请求后才能看到 CI。',
      'smoke.command': '命令',
      'smoke.duration': '耗时',
      'smoke.exit': '退出码',
      'smoke.notRun': '尚未运行',
      'smoke.run': '运行烟测',
      'smoke.running': '正在运行…',
      'smoke.config': '命令与超时读自设置，在设置页修改',
      'smoke.timeout': '超时',
      'smoke.logTitle': '烟测日志',
      'smoke.empty': '还没有烟测日志',
      'smoke.emptyHint': '运行烟测后这里会显示输出。',
      'smoke.truncated': '日志已截断',
      'smoke.errorLabel': '失败原因：',
      'smoke.lastRun': '最近运行',
      'artifacts.title': '构建产物',
      'artifacts.emptyTitle': '暂无构建产物',
      'artifacts.emptyHint': '构建阶段成功后，产出的文件会显示在这里。',
      'artifacts.download': '下载',
      'artifacts.openInGitLab': '在 GitLab 查看',
      'artifacts.downloadHint': '按 GitLab 归档内路径下载该产物；若提示不存在，请使用“下载全部产物（zip）”。',
      'artifacts.downloadAll': '下载全部产物（zip）',
      'artifacts.stage': '阶段',
      'artifacts.downloadLabel': '下载 {filename}',
      'artifacts.downloading': '下载中…',
      'artifacts.preparingDownload': '准备下载…',
      'artifacts.downloadProgress': '下载中 {percent}% · {loaded} / {total}',
      'artifacts.downloadUnknown': '下载中 · 已下载 {loaded}',
      'artifacts.downloadDone': '已完成 · {loaded}',
      'artifacts.downloadFailed': '下载失败：{message}',
      'artifacts.downloadFallback': '浏览器不支持带进度下载，已交给浏览器默认下载',
      'artifacts.cancelDownload': '取消下载',
      'artifacts.neverExpire': '不过期',
      'artifacts.rowMeta': '大小 {size} · 过期 {expire}',
      'settings.connectionTitle': '连接设置',
      'settings.flowTitle': '流程配置',
      'settings.flowHint': '保存后立即写入 Host 配置。',
      'settings.repoPath': '本地仓库路径',
      'settings.repoPathHint': '必须是本项目的本地 git clone 目录；可在这里直接切换分支。',
      'workspace.localPath': '本地工作目录',
      'workspace.pick': '选择目录',
      'workspace.picking': '选择中…',
      'workspace.detect': '识别仓库',
      'workspace.branch': '分支',
      'workspace.noBranch': '无分支',
      'workspace.placeholder': '选择或输入本地 git clone 目录，例如 D:\\work\\project',
      'workspace.remote': '远程：{url}',
      'workspace.noRemote': '该目录没有 origin 远程，请确认它是通过 git clone 得到的仓库。',
      'workspace.notGit': '不是 Git 仓库：{error}',
      'workspace.ciConfig': '已发现 .gitlab-ci.yml',
      'workspace.detected': '已从本地仓库识别 GitLab 地址，请填写用户名和密码登录。',
      'workspace.branchSwitched': '已切换到分支 {branch}',
      'workspace.loginHint': '先选择本地 git clone 目录，插件会自动识别 GitLab 仓库地址；也可以手动填写仓库地址。',
      'settings.workingDir': '工作目录',
      'settings.targetBranch': '目标分支',
      'settings.sourceBranch': '源分支（可选）',
      'settings.sourceBranchPlaceholder': '留空则自动生成 dsh/flow-时间戳',
      'settings.branchPrefix': '分支前缀',
      'settings.smokeCommand': '烟测命令',
      'settings.smokeTimeout': '烟测超时（秒）',
      'settings.functionalStages': '功能测试阶段（逗号分隔）',
      'settings.fullStages': '全量测试阶段（逗号分隔）',
      'settings.buildStage': '构建阶段',
      'settings.buildJobName': '构建 Job 名称（可选）',
      'settings.buildJobNamePlaceholder': '留空则取构建阶段第一个成功的 Job',
      'settings.autoMerge': '构建成功后自动合并',
      'settings.autoPlayBuild': '自动运行手动构建 Job',
      'settings.insecureTls': '跳过 TLS 证书校验',
      'settings.pollInterval': '轮询间隔（秒）',
      'settings.ciTimeout': 'CI 超时（分钟）',
      'settings.commitMessage': '提交信息（可选）',
      'settings.commitMessagePlaceholder': '留空则自动生成',
      'settings.save': '保存设置',
      'settings.testConnection': '测试连接',
      'settings.saveConnection': '保存连接',
      'settings.logout': '退出登录',
      'settings.logoutConfirm': '确认退出登录？',
      'settings.passwordKeep': '留空表示不修改',
      'settings.repoUrl': '仓库地址',
      'settings.username': '用户名',
      'settings.password': '密码',
      'settings.token': '访问令牌（可选）',
      'settings.tokenHint': '个人访问令牌需要 api、read_repository、write_repository 权限；密码与令牌留空表示沿用已保存的凭据。',
      'settings.connectionHint': '凭据只保存在 DSH Host 上，不会写入浏览器。',
      'settings.identity': '当前项目 {project} · 当前用户 {user}',
      'validation.numberInvalid': '{field}需要是正数',
    }

    const EN = {
      'sidebar.label': 'GitLab Pipelines',
      'app.title': 'GitLab Pipelines',
      'app.loading': 'Loading state…',
      'app.errorTitle': 'Could not load state',
      'app.staleHint': 'Refresh failed; showing the last loaded state',
      'header.connectionLine': '{project} · @{username}',
      'header.notConnected': 'Not connected',
      'header.status.running': 'Running',
      'header.status.awaitingFix': 'Awaiting fix',
      'header.status.succeeded': 'Succeeded',
      'header.status.failed': 'Failed',
      'header.status.aborted': 'Aborted',
      'header.status.idle': 'Idle',
      'header.refresh': 'Refresh state',
      'header.settings': 'Open settings',
      'tabs.label': 'Page views',
      'tab.overview': 'Overview',
      'tab.smoke': 'Local smoke',
      'tab.artifacts': 'Artifacts',
      'tab.mr': 'Merge request',
      'tab.settings': 'Settings',
      'common.confirm': 'Confirm',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'common.retry': 'Retry',
      'common.processing': 'Working…',
      'common.none': 'None',
      'common.unknown': 'Unknown',
      'common.openGitLab': 'Open in GitLab',
      'common.showSecret': 'Show password',
      'common.hideSecret': 'Hide password',
      'status.idle': 'Idle',
      'status.running': 'Running',
      'status.pending': 'Pending',
      'status.created': 'Created',
      'status.preparing': 'Preparing',
      'status.waiting_for_resource': 'Waiting for resource',
      'status.success': 'Success',
      'status.succeeded': 'Succeeded',
      'status.failed': 'Failed',
      'status.canceled': 'Canceled',
      'status.skipped': 'Skipped',
      'status.manual': 'Manual',
      'status.scheduled': 'Scheduled',
      'status.passed': 'Passed',
      'status.aborted': 'Aborted',
      'status.awaiting-fix': 'Awaiting fix',
      'status.unknown': 'Unknown status',
      'toast.done': 'Done',
      'duration.seconds': '{value}s',
      'duration.minutes': '{minutes}m {seconds}s',
      'size.bytes': 'B',
      'size.kb': 'KB',
      'size.mb': 'MB',
      'size.gb': 'GB',
      'error.repoUrlRequired': 'Enter the GitLab repository URL',
      'error.usernameRequired': 'Enter your username',
      'error.credentialRequired': 'Enter a password or access token',
      'error.credentialsRejected': 'The username or password is incorrect',
      'error.repoPathRequired': 'Set the local repository path in Settings first',
      'error.smokeRequired': 'Set the smoke command in Settings first',
      'error.unknown': 'The action failed; try again later',
      'error.withHint': '{hint}: {message}',
      'error.authFailed': 'Authentication failed; check your credentials',
      'error.unauthorized': 'Host authentication expired',
      'error.notFound': 'GitLab resource not found',
      'error.conflict': 'Merge conflict; resolve it first',
      'error.timeout': 'The operation timed out; try again',
      'error.network': 'Cannot reach the Host; check the network',
      'error.invalidInput': 'The input is invalid; check it and retry',
      'error.notLoggedIn': 'Connect to GitLab in Settings first',
      'error.passwordLoginFailed': 'Password sign-in failed; check the account or use a personal access token',
      'error.twoFactorRequired': 'This account enforces two-factor authentication; use a personal access token',
      'error.signInPageFailed': 'Could not read the GitLab sign-in page; check the service URL',
      'error.gitlabUnreachable': 'Cannot reach GitLab; check the network or service URL',
      'error.buildNotReady': 'The build has not succeeded yet, so merging is unavailable',
      'error.originMismatch': 'The local repository origin does not match the connected GitLab project',
      'error.noNewCommit': 'No new commit was detected; fix the code first',
      'error.mergeFailed': 'Merge failed; check conflicts or approvals',
      'error.smokeBusy': 'The local smoke test is already running; wait for it',
      'auth.lostTitle': 'The page lost Host authentication',
      'auth.lostBody': 'Refresh the page and sign in to DSH again.',
      'auth.refreshPage': 'Refresh page',
      'login.title': 'Connect to GitLab',
      'login.description': 'Enter the repository URL and credentials to view pipelines, artifacts, and merge requests.',
      'login.repoUrl': 'Repository URL',
      'login.repoUrlPlaceholder': 'https://gitlab.com/group/project',
      'login.username': 'Username',
      'login.password': 'Password',
      'login.token': 'Personal access token',
      'login.tokenToggle': 'Use an access token (optional, recommended for 2FA users)',
      'login.advanced': 'Advanced: service URL and project path',
      'login.advancedHide': 'Hide advanced options',
      'login.advancedHint': 'Only for GitLab under a relative URL root (for example https://host/gitlab) or when the repository URL cannot derive the project path.',
      'login.serviceUrl': 'GitLab service URL (optional)',
      'login.serviceUrlPlaceholder': 'https://gitlab.example.com or https://host/gitlab',
      'login.projectPath': 'Project path (optional)',
      'login.projectPathPlaceholder': 'group/subgroup/project',
      'login.tokenHide': 'Hide access token',
      'login.insecureTls': 'Skip TLS certificate verification',
      'login.insecureTlsHint': 'Only for private deployments with self-signed certificates',
      'login.submit': 'Connect to GitLab',
      'login.working': 'Connecting…',
      'login.success': 'Connected to GitLab',
      'action.start': 'Start full workflow',
      'action.startConfirm': 'Commit and push?',
      'action.continue': 'Fix and retry',
      'action.continueConfirm': 'Commit and push?',
      'action.abort': 'Abort workflow',
      'action.abortConfirm': 'Abort the workflow?',
      'action.restart': 'Discard and restart',
      'action.restartConfirm': 'Discard the parked workflow state and start a new full run?',
      'action.runSmoke': 'Run smoke test again',
      'action.refresh': 'Refresh',
      'overview.flowTitle': 'Workflow steps',
      'overview.noFlow': 'No workflow yet',
      'overview.awaitingTitle': 'Awaiting a fix',
      'overview.awaitingReason': 'Reason: {reason}',
      'overview.awaitingStage': 'Failed step: {stage}',
      'overview.awaitingHint': 'After fixing the code, choose Continue: the plugin commits, pushes, and re-runs CI automatically. You can also discard the run and restart.',
      'diagnostics.title': 'GitLab read diagnostics',
      'diagnostics.hint': 'The latest read reported these issues; board data may be stale. Check the network, credentials, or GitLab permissions.',
      'diagnostics.dismiss': 'Dismiss',
      'overview.smokeTitle': 'Local smoke',
      'overview.smokeViewFull': 'View full log',
      'overview.smokeExit': 'Exit code {code}',
      'overview.startHint': 'Set the local repository path and smoke command in Settings to start the full workflow',
      'pipeline.title': 'Pipeline',
      'pipeline.emptyTitle': 'No pipeline yet',
      'pipeline.waitingTitle': 'Merge request created, waiting for CI',
      'pipeline.waitingHint': 'GitLab is creating the pipeline for this merge request; this board refreshes automatically.',
      'pipeline.openMr': 'Open merge request',
      'pipeline.emptyHint': 'Push the branch and create a merge request to see pipelines and stages here.',
      'pipeline.id': 'Pipeline #{id}',
      'pipeline.meta': 'Ref {ref} · commit {sha}',
      'pipeline.open': 'Open in GitLab',
      'pipeline.select': 'Recent pipelines',
      'pipeline.stageCount': '{done}/{total} passed',
      'pipeline.stageFailed': '{count} failed',
      'pipeline.retryPipeline': 'Retry pipeline',
      'pipeline.retryPipelineConfirm': 'Retry the failed jobs?',
      'pipeline.noJobs': 'No jobs in this stage',
      'job.log': 'Log',
      'job.logUnavailable': 'This job has not started yet and has no log',
      'job.cancel': 'Cancel',
      'job.retry': 'Retry',
      'job.play': 'Run',
      'job.manual': 'Manual',
      'job.allowedFailure': 'Allowed to fail',
      'job.duration': 'Duration',
      'job.logTitle': 'Job log',
      'job.logEmpty': 'No log output yet',
      'job.logLoading': 'Loading log…',
      'job.logTruncated': 'Log truncated',
      'job.logError': 'Failed to load the log',
      'job.stage': 'Stage',
      'mr.title': 'Merge request',
      'mr.iid': 'Merge request !{iid}',
      'mr.stateLabel': 'State',
      'mr.state.opened': 'Open',
      'mr.state.merged': 'Merged',
      'mr.state.closed': 'Closed',
      'mr.state.locked': 'Locked',
      'mr.mergeStatus': 'Merge status',
      'mr.conflicts': 'Has conflicts',
      'mr.noConflicts': 'No conflicts',
      'mr.headSha': 'HEAD commit',
      'mr.open': 'Open in GitLab',
      'mr.merge': 'Merge now',
      'mr.mergeConfirm': 'Merge this request?',
      'mr.autoMerge': 'Auto-merges after the build passes',
      'mr.autoMergeOff': 'Auto-merge is off; merge manually here after the build passes',
      'mr.mergeDisabled': 'Merge is available after the build passes without conflicts',
      'mr.updated': 'Updated {time}',
      'mr.author': 'Author',
      'mr.pipeline': 'Pipeline',
      'mr.branches': '{source} → {target}',
      'mr.noneTitle': 'No merge request yet',
      'mr.noneHint': 'CI appears after the branch is pushed and a merge request is created.',
      'smoke.command': 'Command',
      'smoke.duration': 'Duration',
      'smoke.exit': 'Exit code',
      'smoke.notRun': 'Not run yet',
      'smoke.run': 'Run smoke test',
      'smoke.running': 'Running…',
      'smoke.config': 'Command and timeout come from Settings; edit them there',
      'smoke.timeout': 'Timeout',
      'smoke.logTitle': 'Smoke log',
      'smoke.empty': 'No smoke log yet',
      'smoke.emptyHint': 'Run the smoke test to see its output here.',
      'smoke.truncated': 'Output truncated',
      'smoke.errorLabel': 'Failure reason:',
      'smoke.lastRun': 'Last run',
      'artifacts.title': 'Build artifacts',
      'artifacts.emptyTitle': 'No artifacts yet',
      'artifacts.emptyHint': 'Files from the build stage appear here after it succeeds.',
      'artifacts.download': 'Download',
      'artifacts.openInGitLab': 'Open in GitLab',
      'artifacts.downloadHint': 'Download this artifact at its archive path; if it is nested, use Download all artifacts (.zip).',
      'artifacts.downloadAll': 'Download all artifacts (zip)',
      'artifacts.stage': 'Stage',
      'artifacts.downloadLabel': 'Download {filename}',
      'artifacts.downloading': 'Downloading…',
      'artifacts.preparingDownload': 'Preparing download…',
      'artifacts.downloadProgress': 'Downloading {percent}% · {loaded} / {total}',
      'artifacts.downloadUnknown': 'Downloading · {loaded} received',
      'artifacts.downloadDone': 'Completed · {loaded}',
      'artifacts.downloadFailed': 'Download failed: {message}',
      'artifacts.downloadFallback': 'This browser cannot stream with progress; the browser download has started.',
      'artifacts.cancelDownload': 'Cancel download',
      'artifacts.neverExpire': 'No expiry',
      'artifacts.rowMeta': 'Size {size} · expires {expire}',
      'settings.connectionTitle': 'Connection',
      'settings.flowTitle': 'Flow configuration',
      'settings.flowHint': 'Saved settings are written to the Host immediately.',
      'settings.repoPath': 'Local repository path',
      'settings.repoPathHint': 'It must be a local git clone of this project; branches can be switched right here.',
      'workspace.localPath': 'Local working directory',
      'workspace.pick': 'Choose folder',
      'workspace.picking': 'Choosing…',
      'workspace.detect': 'Detect repository',
      'workspace.branch': 'Branch',
      'workspace.noBranch': 'No branch',
      'workspace.placeholder': 'Choose or type a local git clone directory, e.g. D:\\work\\project',
      'workspace.remote': 'Remote: {url}',
      'workspace.noRemote': 'This directory has no origin remote; make sure it is a git clone.',
      'workspace.notGit': 'Not a Git repository: {error}',
      'workspace.ciConfig': '.gitlab-ci.yml found',
      'workspace.detected': 'Detected the GitLab repository URL from the local clone; now sign in with your username and password.',
      'workspace.branchSwitched': 'Switched to branch {branch}',
      'workspace.loginHint': 'Choose a local git clone first; the plugin detects the GitLab repository URL automatically. You can also type the URL manually.',
      'settings.workingDir': 'Working directory',
      'settings.targetBranch': 'Target branch',
      'settings.sourceBranch': 'Source branch (optional)',
      'settings.sourceBranchPlaceholder': 'Leave blank to generate dsh/flow-<timestamp>',
      'settings.branchPrefix': 'Branch prefix',
      'settings.smokeCommand': 'Smoke command',
      'settings.smokeTimeout': 'Smoke timeout (s)',
      'settings.functionalStages': 'Functional test stages (comma separated)',
      'settings.fullStages': 'Full test stages (comma separated)',
      'settings.buildStage': 'Build stage',
      'settings.buildJobName': 'Build job name (optional)',
      'settings.buildJobNamePlaceholder': 'Blank picks the first successful build job',
      'settings.autoMerge': 'Auto-merge after the build passes',
      'settings.autoPlayBuild': 'Play manual build jobs automatically',
      'settings.insecureTls': 'Skip TLS certificate verification',
      'settings.pollInterval': 'Poll interval (s)',
      'settings.ciTimeout': 'CI timeout (min)',
      'settings.commitMessage': 'Commit message (optional)',
      'settings.commitMessagePlaceholder': 'Blank generates one',
      'settings.save': 'Save settings',
      'settings.testConnection': 'Test connection',
      'settings.saveConnection': 'Save connection',
      'settings.logout': 'Sign out',
      'settings.logoutConfirm': 'Sign out now?',
      'settings.passwordKeep': 'Leave blank to keep current',
      'settings.repoUrl': 'Repository URL',
      'settings.username': 'Username',
      'settings.password': 'Password',
      'settings.token': 'Access token (optional)',
      'settings.tokenHint': 'The personal access token needs api, read_repository, and write_repository scopes; leave password and token blank to reuse stored credentials.',
      'settings.connectionHint': 'Credentials stay on the DSH Host and never reach the browser.',
      'settings.identity': 'Current project {project} · current user {user}',
      'validation.numberInvalid': '{field} must be a positive number',
    }

    // ---------------------------------------------------------------------------
    // Component-owned stylesheet. Every selector is scoped under glf- and every
    // paint comes from a Host theme alias token with a token fallback.
    // ---------------------------------------------------------------------------
    const CSS = `
.glf-page {
  --glf-bg: var(--dsw-alias-bg-base, transparent);
  --glf-layer-1: var(--dsw-alias-bg-layer-1, var(--glf-bg));
  --glf-layer-2: var(--dsw-alias-bg-layer-2, var(--glf-layer-1));
  --glf-border: var(--dsw-alias-border-l1, var(--dsw-alias-border-l2, currentColor));
  --glf-border-strong: var(--dsw-alias-border-l2, var(--glf-border));
  --glf-text: var(--dsw-alias-label-primary, inherit);
  --glf-text-2: var(--dsw-alias-label-secondary, var(--glf-text));
  --glf-text-3: var(--dsw-alias-label-tertiary, var(--glf-text-2));
  --glf-caption: var(--dsw-alias-label-caption, var(--glf-text-3));
  --glf-accent: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, currentColor)));
  --glf-accent-hover: var(--dsw-alias-button-primary-hover, var(--glf-accent));
  --glf-on-accent: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-primary-inverted, var(--dsw-alias-label-on-color, var(--glf-bg))));
  --glf-hover: var(--dsw-alias-interactive-bg-hover, var(--glf-layer-2));
  --glf-ok: var(--dsw-alias-state-success-primary, currentColor);
  --glf-warn: var(--dsw-alias-state-warn-primary, currentColor);
  --glf-err: var(--dsw-alias-state-error-primary, currentColor);
  --glf-idle: var(--dsw-alias-state-idle-primary, var(--glf-text-3));
  --glf-run: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, currentColor));
  --glf-ring: var(--dsw-focus-ring-color, var(--glf-run));
  --glf-radius-card: var(--dsw-radius-lg, 12px);
  --glf-radius-ctrl: var(--dsw-radius-sm, 6px);
  --glf-mono: var(--ds-font-family-code, var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace));
  box-sizing: border-box;
  height: 100%;
  overflow-y: auto;
  padding-top: var(--dsh-frame-top-clearance, 48px);
  padding-right: 24px;
  padding-bottom: 56px;
  padding-left: 24px;
  background: var(--glf-bg);
  color: var(--glf-text);
  font-size: 13px;
  line-height: 20px;
}
.glf-inner {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  max-width: 1180px;
  margin: 0 auto;
  min-width: 0;
}
.glf-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  min-width: 0;
}
.glf-header-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.glf-brand {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
}
.glf-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.glf-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 500;
}
.glf-subtitle {
  margin: 0;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--glf-text-2);
  overflow-wrap: anywhere;
}
.glf-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.glf-tabs {
  display: flex;
  gap: 4px;
  overflow-x: auto;
  padding-bottom: 2px;
  min-width: 0;
}
.glf-tab {
  flex: none;
  height: 28px;
  padding: 0 12px;
  border: 0.5px solid transparent;
  border-radius: var(--glf-radius-ctrl);
  background: transparent;
  color: var(--glf-text-2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.glf-tab:hover {
  background: var(--glf-hover);
  color: var(--glf-text);
}
.glf-tab[aria-selected='true'] {
  background: var(--glf-layer-2);
  border-color: var(--glf-border);
  color: var(--glf-text);
}
.glf-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.glf-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 14px 16px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-card);
  background: var(--glf-layer-1);
}
.glf-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
  min-width: 0;
}
.glf-card-head-main {
  display: flex;
  flex: 1 1 220px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.glf-card-title {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  font-weight: 600;
}
.glf-card-sub {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--glf-text-3);
  overflow-wrap: anywhere;
}
.glf-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.glf-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-sizing: border-box;
  height: 30px;
  padding: 0 12px;
  border: 0.5px solid var(--glf-border-strong);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-1);
  color: var(--glf-text);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-decoration: none;
  cursor: pointer;
}
.glf-btn:hover:not(:disabled) {
  background: var(--glf-hover);
}
.glf-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.glf-btn-sm {
  height: 26px;
  padding: 0 10px;
  font-size: 12.5px;
}
.glf-btn-primary {
  background: var(--glf-accent);
  border-color: transparent;
  color: var(--glf-on-accent);
}
.glf-btn-primary:hover:not(:disabled) {
  background: var(--glf-accent-hover);
}
.glf-btn-danger {
  background: transparent;
  border-color: color-mix(in srgb, var(--glf-err) 35%, transparent);
  color: var(--glf-err);
}
.glf-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--glf-err) 10%, transparent);
}
.glf-btn-block {
  width: 100%;
  height: 34px;
}
.glf-link-btn {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--glf-text-2);
  font: inherit;
  font-size: 12px;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}
.glf-link-btn:hover {
  color: var(--glf-text);
}
.glf-link {
  color: var(--glf-run);
  text-decoration: none;
}
.glf-link:hover {
  text-decoration: underline;
}
.glf-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--glf-radius-ctrl);
  background: transparent;
  color: var(--glf-caption);
  cursor: pointer;
}
.glf-icon-btn:hover:not(:disabled) {
  background: var(--glf-hover);
  color: var(--glf-text);
}
.glf-icon-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.glf-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 20px;
  padding: 0 8px;
  border: 0.5px solid color-mix(in srgb, var(--glf-tone, var(--glf-text-3)) 30%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--glf-tone, var(--glf-text-3)) 12%, transparent);
  color: var(--glf-tone, var(--glf-text-2));
  font-size: 11.5px;
  line-height: 1;
  white-space: nowrap;
}
.glf-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--glf-tone, currentColor);
}
.glf-dot {
  display: inline-block;
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--glf-tone, var(--glf-idle));
}
.glf-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--glf-tone, var(--glf-text-3)) 14%, transparent);
  color: var(--glf-tone, var(--glf-text-2));
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}
.glf-chip[data-tone='success'],
.glf-tag[data-tone='success'],
.glf-dot[data-tone='success'] {
  --glf-tone: var(--glf-ok);
}
.glf-chip[data-tone='running'],
.glf-tag[data-tone='running'],
.glf-dot[data-tone='running'] {
  --glf-tone: var(--glf-run);
}
.glf-chip[data-tone='warn'],
.glf-tag[data-tone='warn'],
.glf-dot[data-tone='warn'] {
  --glf-tone: var(--glf-warn);
}
.glf-chip[data-tone='error'],
.glf-tag[data-tone='error'],
.glf-dot[data-tone='error'] {
  --glf-tone: var(--glf-err);
}
.glf-chip[data-tone='idle'],
.glf-tag[data-tone='idle'],
.glf-dot[data-tone='idle'] {
  --glf-tone: var(--glf-idle);
}
.glf-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
.glf-confirm {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.glf-confirm-q {
  font-size: 12.5px;
  color: var(--glf-text-2);
}
.glf-flow {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 4px;
  min-width: 0;
}
.glf-step {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 124px;
  max-width: 190px;
  padding: 8px 10px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
}
.glf-step-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.glf-step-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--glf-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.glf-step-detail {
  font-size: 11.5px;
  color: var(--glf-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.glf-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 0.5px solid color-mix(in srgb, var(--glf-warn) 35%, transparent);
  border-radius: var(--glf-radius-card);
  background: var(--dsw-alias-state-warn-tertiary, color-mix(in srgb, var(--glf-warn) 10%, transparent));
}
.glf-banner-main {
  display: flex;
  flex: 1 1 320px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.glf-banner-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--glf-text);
}
.glf-banner-text {
  margin: 0;
  font-size: 12.5px;
  color: var(--glf-text-2);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.glf-diag-list {
  margin: 2px 0 0;
  padding-left: 16px;
  font-size: 12.5px;
  color: var(--glf-text-2);
}
.glf-diag-list li {
  overflow-wrap: anywhere;
}
.glf-banner-warn {
  border-color: color-mix(in srgb, var(--glf-warn) 45%, transparent);
  background: color-mix(in srgb, var(--glf-warn) 8%, transparent);
}
.glf-meta-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.glf-banner-error {
  margin: 0;
  padding: 8px 12px;
  border: 0.5px solid color-mix(in srgb, var(--glf-err) 40%, transparent);
  border-radius: var(--glf-radius-ctrl);
  background: color-mix(in srgb, var(--glf-err) 10%, transparent);
  color: var(--glf-err);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.glf-meta {
  font-size: 12px;
  color: var(--glf-text-3);
}
.glf-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--glf-text-3);
  overflow-wrap: anywhere;
}
.glf-hint-text {
  margin: 0;
  font-size: 12.5px;
  line-height: 18px;
  color: var(--glf-text-2);
  overflow-wrap: anywhere;
}
.glf-error-text {
  color: var(--glf-err);
}
.glf-mono {
  font-family: var(--glf-mono);
}
.glf-code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--glf-layer-2);
  color: var(--glf-text-2);
  font-family: var(--glf-mono);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.glf-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
  padding: 8px 0;
}
.glf-empty-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 500;
}
.glf-empty-action {
  margin-top: 2px;
}
.glf-state-card {
  align-items: center;
  padding: 32px 24px;
  text-align: center;
}
.glf-state-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
}
.glf-state-action {
  margin-top: 4px;
}
.glf-stages {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr));
  gap: 12px;
  min-width: 0;
}
@media (min-width: 1000px) {
  .glf-stages {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
.glf-stage {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
}
.glf-stage-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 8px;
  min-width: 0;
}
.glf-stage-name {
  font-size: 12.5px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.glf-stage-counts {
  font-size: 11.5px;
  color: var(--glf-text-3);
  font-variant-numeric: tabular-nums;
}
.glf-jobs {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.glf-job {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 8px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-1);
}
.glf-job-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.glf-job-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.glf-job-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.glf-job-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.glf-mini {
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
}
.glf-log-drawer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px 14px;
  border: 0.5px solid var(--glf-border-strong);
  border-radius: var(--glf-radius-card);
  background: var(--glf-layer-1);
}
.glf-log-head-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.glf-log-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.glf-logbox {
  max-height: 360px;
  overflow: auto;
  padding: 10px 12px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
}
.glf-log {
  margin: 0;
  color: var(--glf-text-2);
  font-family: var(--glf-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.glf-summary-log {
  max-height: 220px;
  overflow: auto;
  padding: 10px 12px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
}
.glf-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 12px 16px;
  min-width: 0;
}
.glf-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.glf-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}
.glf-field-head .glf-label {
  margin-right: auto;
}
.glf-field-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.glf-branch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--glf-text-3);
}
.glf-select-branch {
  width: auto;
  max-width: 220px;
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
}
.glf-field-switch {
  grid-column: 1 / -1;
  gap: 4px;
}
.glf-label {
  font-size: 12.5px;
  color: var(--glf-text-2);
}
.glf-secret-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--glf-text-3);
  cursor: pointer;
}
.glf-secret-toggle:hover,
.glf-secret-toggle:focus-visible {
  color: var(--glf-text);
  background: var(--glf-hover);
}
.glf-input,
.glf-select {
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: 0.5px solid var(--glf-border-strong);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
  color: var(--glf-text);
  font: inherit;
  font-size: 13px;
}
.glf-select {
  cursor: pointer;
}
.glf-input[aria-invalid='true'] {
  border-color: var(--glf-err);
}
.glf-field-error {
  margin: -2px 0 0;
  color: var(--glf-err);
  font-size: 12px;
  line-height: 18px;
}
.glf-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.glf-switch input {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}
.glf-switch-track {
  position: relative;
  flex: none;
  width: 32px;
  height: 18px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));
  transition: background 120ms ease;
}
.glf-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1, white));
  transition: transform 120ms ease;
}
.glf-switch input:checked + .glf-switch-track {
  background: var(--dsw-alias-button-primary-fill, var(--glf-accent));
}
.glf-switch input:checked + .glf-switch-track .glf-switch-thumb {
  background: var(--dsw-alias-label-primary-foreground, var(--glf-on-accent));
  transform: translateX(14px);
}
.glf-switch input:focus-visible + .glf-switch-track {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--glf-ring);
  outline-offset: 2px;
}
.glf-switch input:disabled + .glf-switch-track {
  opacity: 0.5;
}
.glf-switch-text {
  font-size: 12.5px;
  color: var(--glf-text);
}
.glf-form-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.glf-login-wrap {
  display: flex;
  justify-content: center;
  padding: 24px 0;
}
.glf-login-card {
  width: 100%;
  max-width: 460px;
  gap: 12px;
  padding: 20px;
}
.glf-advanced {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
  border: 0.5px solid var(--glf-border);
  border-radius: 8px;
}
.glf-login-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 600;
}
.glf-art-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.glf-art-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.glf-art-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--glf-border);
  border-radius: var(--glf-radius-ctrl);
  background: var(--glf-layer-2);
}
.glf-art-main {
  display: flex;
  flex: 1 1 220px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.glf-art-name {
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.glf-art-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.glf-download-control {
  display: inline-flex;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
  max-width: 260px;
}
.glf-download-control .glf-btn {
  width: 100%;
}
.glf-progress-track {
  position: relative;
  width: 100%;
  height: 5px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--glf-layer-3);
}
.glf-progress-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--glf-accent);
  transition: width 120ms linear;
}
.glf-progress-fill.glf-progress-indeterminate {
  width: 35%;
  animation: glf-progress-slide 1.1s ease-in-out infinite;
}
@keyframes glf-progress-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(320%); }
}
.glf-progress-text {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  font-size: 11.5px;
  line-height: 16px;
  color: var(--glf-text-3);
  overflow-wrap: anywhere;
}
.glf-progress-text.is-error {
  color: var(--glf-err);
}
.glf-mr-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 16px;
}
.glf-mr-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.glf-mr-title {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.glf-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
  gap: 8px 16px;
  margin: 0;
}
.glf-fact {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.glf-fact-label {
  margin: 0;
  font-size: 12px;
  color: var(--glf-text-3);
}
.glf-fact-value {
  margin: 0;
  font-size: 13px;
  color: var(--glf-text);
  overflow-wrap: anywhere;
}
.glf-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 60;
  max-width: min(520px, calc(100vw - 32px));
  padding: 10px 14px;
  border: 0.5px solid var(--glf-border-strong);
  border-radius: var(--glf-radius-card);
  background: var(--dsw-alias-bg-overlay, var(--glf-layer-1));
  color: var(--glf-text);
  box-shadow: var(--dsw-elevation-prominent, none);
  font-size: 13px;
  transform: translateX(-50%);
}
.glf-toast[data-tone='success'] {
  border-color: color-mix(in srgb, var(--glf-ok) 45%, transparent);
}
.glf-toast[data-tone='error'] {
  border-color: color-mix(in srgb, var(--glf-err) 45%, transparent);
  color: var(--glf-err);
}
.glf-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: glf-spin 800ms linear infinite;
}
@keyframes glf-spin {
  to {
    transform: rotate(360deg);
  }
}
.glf-btn:focus-visible,
.glf-icon-btn:focus-visible,
.glf-tab:focus-visible,
.glf-link-btn:focus-visible,
.glf-input:focus-visible,
.glf-select:focus-visible,
.glf-link:focus-visible,
.glf-log:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--glf-ring);
  outline-offset: 1px;
}
@media (min-width: 900px) {
  .glf-page {
    padding-right: 32px;
    padding-left: 32px;
  }
}
@media (max-width: 640px) {
  .glf-page {
    padding-right: 16px;
    padding-left: 16px;
    padding-bottom: 40px;
  }
  .glf-title {
    font-size: 18px;
    line-height: 26px;
  }
  .glf-card {
    padding: 12px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .glf-spinner {
    animation: none;
  }
  .glf-switch-track,
  .glf-switch-thumb {
    transition: none;
  }
}
`

    // ---------------------------------------------------------------------------
    // Translation helpers.
    // ---------------------------------------------------------------------------
    function interpolate(text, params) {
      if (!params) return text
      return String(text).replace(/\{(\w+)\}/g, function (match, name) {
        const value = params[name]
        return value === undefined || value === null ? match : String(value)
      })
    }

    /** Translator backed by the local dictionaries, used when the Host injects no t seat. */
    function localTranslate(key, params) {
      const text = Object.prototype.hasOwnProperty.call(ZH, key)
        ? ZH[key]
        : Object.prototype.hasOwnProperty.call(EN, key)
          ? EN[key]
          : key
      return interpolate(text, params)
    }

    /** Prefer the slot-injected translator; fall back to the local dictionaries. */
    function useT(props) {
      const provided = props && typeof props.t === 'function' ? props.t : null
      return useMemo(function () {
        return provided || localTranslate
      }, [provided])
    }

    // ---------------------------------------------------------------------------
    // Status vocabulary.
    // ---------------------------------------------------------------------------
    const STATUS_LABEL_KEYS = {
      idle: 'status.idle',
      running: 'status.running',
      pending: 'status.pending',
      created: 'status.created',
      preparing: 'status.preparing',
      waiting_for_resource: 'status.waiting_for_resource',
      success: 'status.success',
      succeeded: 'status.succeeded',
      failed: 'status.failed',
      canceled: 'status.canceled',
      skipped: 'status.skipped',
      manual: 'status.manual',
      scheduled: 'status.scheduled',
      passed: 'status.passed',
      aborted: 'status.aborted',
      'awaiting-fix': 'status.awaiting-fix',
    }

    const WORKFLOW_STATE_KEYS = {
      running: 'header.status.running',
      'awaiting-fix': 'header.status.awaitingFix',
      succeeded: 'header.status.succeeded',
      failed: 'header.status.failed',
      aborted: 'header.status.aborted',
      idle: 'header.status.idle',
    }

    const WORKFLOW_STATE_TONES = {
      running: 'running',
      'awaiting-fix': 'warn',
      succeeded: 'success',
      failed: 'error',
      aborted: 'idle',
      idle: 'idle',
    }

    const MR_STATE_KEYS = {
      opened: 'mr.state.opened',
      merged: 'mr.state.merged',
      closed: 'mr.state.closed',
      locked: 'mr.state.locked',
    }

    const ERROR_CODE_KEYS = {
      'auth-failed': 'error.authFailed',
      unauthorized: 'error.unauthorized',
      'not-found': 'error.notFound',
      conflict: 'error.conflict',
      timeout: 'error.timeout',
      'ci-timeout': 'error.timeout',
      network: 'error.network',
      'invalid-input': 'error.invalidInput',
      'not-logged-in': 'error.notLoggedIn',
      'smoke-busy': 'error.smokeBusy',
      'password-login-failed': 'error.passwordLoginFailed',
      'two-factor-required': 'error.twoFactorRequired',
      'sign-in-page-failed': 'error.signInPageFailed',
      'gitlab-unreachable': 'error.gitlabUnreachable',
      'build-not-ready': 'error.buildNotReady',
      'origin-mismatch': 'error.originMismatch',
      'no-new-commit': 'error.noNewCommit',
      'merge-failed': 'error.mergeFailed',
    }

    function lookupKey(map, key) {
      if (typeof key !== 'string' || !key) return ''
      return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : ''
    }

    function statusLabel(t, status) {
      if (typeof status !== 'string' || !status) return t('status.unknown')
      const key = lookupKey(STATUS_LABEL_KEYS, status)
      return key ? t(key) : status
    }

    function statusTone(status) {
      if (status === 'success' || status === 'succeeded' || status === 'passed') return 'success'
      if (status === 'failed' || status === 'error') return 'error'
      if (status === 'running' || status === 'pending' || status === 'created' || status === 'preparing' || status === 'waiting_for_resource') return 'running'
      if (status === 'manual' || status === 'scheduled' || status === 'awaiting-fix') return 'warn'
      return 'idle'
    }

    function workflowStatusLabel(t, state) {
      const key = lookupKey(WORKFLOW_STATE_KEYS, state)
      return key ? t(key) : t('header.status.idle')
    }

    function workflowStatusTone(state) {
      return lookupKey(WORKFLOW_STATE_TONES, state) || 'idle'
    }

    function mrStateLabel(t, state) {
      const key = lookupKey(MR_STATE_KEYS, state)
      return key ? t(key) : statusLabel(t, state)
    }

    /** Map an action error to localized hint text that always keeps the server message. */
    function actionErrorText(t, error) {
      const code = error && error.code ? String(error.code) : ''
      const key = lookupKey(ERROR_CODE_KEYS, code)
      const hint = key ? t(key) : ''
      const message = error && error.message ? String(error.message) : ''
      if (hint && message && hint !== message) return t('error.withHint', { hint: hint, message: message })
      if (hint) return hint
      if (message) return message
      return t('error.unknown')
    }

    // ---------------------------------------------------------------------------
    // Formatting helpers.
    // ---------------------------------------------------------------------------
    function shortSha(value) {
      if (typeof value !== 'string' || !value) return ''
      return value.length > 8 ? value.slice(0, 8) : value
    }

    function formatDate(t, value) {
      if (value === null || value === undefined || value === '') return t('common.none')
      const date = new Date(value)
      if (isNaN(date.getTime())) return t('common.none')
      try {
        return date.toLocaleString()
      } catch (cause) {
        return t('common.none')
      }
    }

    function formatDurationMs(t, ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return t('common.none')
      if (ms < 60000) {
        const seconds = Math.round(ms / 100) / 10
        return t('duration.seconds', { value: String(seconds) })
      }
      const minutes = Math.floor(ms / 60000)
      const seconds = Math.round((ms % 60000) / 1000)
      return t('duration.minutes', { minutes: String(minutes), seconds: String(seconds) })
    }

    function formatDurationSeconds(t, seconds) {
      if (typeof seconds !== 'number' || !isFinite(seconds) || seconds < 0) return t('common.none')
      return formatDurationMs(t, seconds * 1000)
    }

    function formatBytes(t, size) {
      if (typeof size !== 'number' || !isFinite(size) || size < 0) return t('common.none')
      if (size < 1024) return String(size) + ' ' + t('size.bytes')
      const units = [['size.kb', 1024], ['size.mb', 1048576], ['size.gb', 1073741824]]
      let unit = units[0]
      for (let index = units.length - 1; index >= 0; index -= 1) {
        if (size >= units[index][1]) {
          unit = units[index]
          break
        }
      }
      const value = Math.round((size / unit[1]) * 10) / 10
      return String(value) + ' ' + t(unit[0])
    }

    function tailLines(text, limit) {
      if (typeof text !== 'string' || !text) return ''
      const lines = text.split('\n')
      if (!limit || lines.length <= limit) return text
      return lines.slice(-limit).join('\n')
    }

    // ANSI escape sequences from GitLab job traces: OSC, CSI, and single-character escapes.
    const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g
    const ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
    const ANSI_OTHER = /\u001b[@-Z\\-_]/g

    function cleanLogText(text) {
      if (typeof text !== 'string') return ''
      let value = text.replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(ANSI_OTHER, '')
      if (value.indexOf('\r') !== -1) {
        const lines = value.split('\n')
        for (let index = 0; index < lines.length; index += 1) {
          const carriage = lines[index].lastIndexOf('\r')
          if (carriage !== -1) lines[index] = lines[index].slice(carriage + 1)
        }
        value = lines.join('\n')
      }
      return value
    }

    function prepareLogText(text, serverTruncated, maxLines) {
      const clean = cleanLogText(text)
      const limit = typeof maxLines === 'number' && maxLines > 0 ? maxLines : LOG_LINE_LIMIT
      const lines = clean.split('\n')
      if (lines.length <= limit) return { text: clean, truncated: !!serverTruncated }
      return { text: lines.slice(-limit).join('\n'), truncated: true }
    }

    function splitList(value) {
      if (typeof value !== 'string' || !value) return []
      return value.split(/[,\s;]+/).map(function (part) { return part.trim() }).filter(Boolean)
    }

    function positiveNumber(value) {
      const parsed = Number(String(value === undefined || value === null ? '' : value).trim())
      return isFinite(parsed) && parsed > 0 ? parsed : null
    }

    function isActiveJobStatus(status) {
      return ACTIVE_STATUSES[status] === 1
    }

    // ---------------------------------------------------------------------------
    // Same-origin HTTP helpers.
    // ---------------------------------------------------------------------------
    function isAbortError(error) {
      return !!error && (error.name === 'AbortError' || error.code === 'abort')
    }

    async function requestJson(path, options) {
      const opts = options || {}
      const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } }
      if (opts.signal) init.signal = opts.signal
      if (opts.body !== undefined) {
        init.headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(opts.body)
      }
      let response
      try {
        response = await fetch(path, init)
      } catch (cause) {
        if (isAbortError(cause)) throw cause
        const networkError = new Error(cause && cause.message ? cause.message : 'network error')
        networkError.code = 'network'
        throw networkError
      }
      let payload = null
      try {
        payload = await response.json()
      } catch (cause) {
        payload = null
      }
      if (response.status === 401) {
        const unauthorizedError = new Error((payload && payload.error && payload.error.message) || 'unauthorized')
        unauthorizedError.code = 'unauthorized'
        unauthorizedError.status = 401
        throw unauthorizedError
      }
      if (payload && payload.ok === false) {
        const serverError = payload.error || {}
        const actionFailure = new Error(serverError.message || 'request failed')
        actionFailure.code = serverError.code || 'unknown'
        actionFailure.status = response.status
        throw actionFailure
      }
      if (!response.ok) {
        const httpFailure = new Error('HTTP ' + response.status)
        httpFailure.code = 'http-' + response.status
        httpFailure.status = response.status
        throw httpFailure
      }
      if (payload === null) {
        const invalidFailure = new Error('invalid response')
        invalidFailure.code = 'invalid-response'
        throw invalidFailure
      }
      return payload.value
    }

    function getState(options) {
      const opts = options || {}
      const query = opts.refresh ? '?refresh=1' : ''
      return requestJson(API + '/state' + query, opts.signal ? { signal: opts.signal } : {})
    }

    function postAction(action, payload) {
      return requestJson(API + '/action', { method: 'POST', body: { action: action, payload: payload || {} } })
    }

    function loadJobLog(jobId, signal) {
      const query = '/log?kind=job&jobId=' + encodeURIComponent(String(jobId)) + '&tailBytes=200000'
      return requestJson(API + query, signal ? { signal: signal } : {})
    }

    function loadSmokeLog(signal) {
      return requestJson(API + '/log?kind=smoke&offset=0', signal ? { signal: signal } : {})
    }

    function newController() {
      return typeof AbortController === 'function' ? new AbortController() : null
    }

    // ---------------------------------------------------------------------------
    // Snapshot polling.
    // ---------------------------------------------------------------------------
    function snapshotIsActive(snapshot) {
      if (!snapshot) return false
      const workflow = snapshot.workflow
      if (workflow && workflow.state === 'running') return true
      const smoke = snapshot.smoke
      if (smoke && smoke.status === 'running') return true
      const pipeline = snapshot.pipeline
      if (pipeline) {
        if (isActiveJobStatus(pipeline.status)) return true
        const stages = Array.isArray(pipeline.stages) ? pipeline.stages : []
        for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
          const stage = stages[stageIndex]
          const jobs = stage && Array.isArray(stage.jobs) ? stage.jobs : []
          for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
            const job = jobs[jobIndex]
            if (job && isActiveJobStatus(job.status)) return true
          }
        }
      }
      const mr = snapshot.mr
      if (mr && mr.pipeline && isActiveJobStatus(mr.pipeline.status)) return true
      return false
    }

    function useSnapshot() {
      const [snapshot, setSnapshot] = useState(null)
      const [status, setStatus] = useState('loading')
      const [error, setError] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const snapshotRef = useRef(null)
      const inFlightRef = useRef(false)
      const pendingRefreshRef = useRef(false)
      const abortRef = useRef(null)
      const aliveRef = useRef(false)
      // Bumped whenever an action's snapshot lands; an older in-flight read is
      // dropped instead of overwriting fresher action state.
      const mutationSeqRef = useRef(0)

      const applySnapshot = useCallback(function (value) {
        const next = value || null
        mutationSeqRef.current += 1
        snapshotRef.current = next
        setSnapshot(next)
        if (next) {
          setStatus('ready')
          setError(null)
        }
      }, [])

      const markUnauthorized = useCallback(function () {
        setStatus('unauthorized')
      }, [])

      const load = useCallback(async function (options) {
        const opts = options || {}
        if (inFlightRef.current) {
          // A manual refresh clicked during a poll must still run afterwards.
          if (opts.refresh) pendingRefreshRef.current = true
          return
        }
        inFlightRef.current = true
        const seq = mutationSeqRef.current
        if (opts.refresh) setRefreshing(true)
        const controller = newController()
        abortRef.current = controller
        try {
          const value = await getState({ refresh: !!opts.refresh, signal: controller ? controller.signal : undefined })
          if (!aliveRef.current) return
          if (seq !== mutationSeqRef.current) return
          if (value) {
            snapshotRef.current = value
            setSnapshot(value)
            setStatus('ready')
            setError(null)
          }
        } catch (cause) {
          if (!aliveRef.current) return
          if (isAbortError(cause)) return
          if (seq !== mutationSeqRef.current) return
          if (cause && cause.code === 'unauthorized') {
            setStatus('unauthorized')
            return
          }
          setError(cause)
          setStatus(function (current) {
            return current === 'ready' ? 'ready' : 'error'
          })
        } finally {
          inFlightRef.current = false
          if (abortRef.current === controller) abortRef.current = null
          if (aliveRef.current) setRefreshing(false)
          if (pendingRefreshRef.current && aliveRef.current) {
            pendingRefreshRef.current = false
            void load({ refresh: true })
          }
        }
      }, [])

      // One self-rescheduling poll loop: a request never stacks, and the delay
      // follows the activity of the state just read (3 s active / 12 s idle).
      useEffect(function () {
        aliveRef.current = true
        let cancelled = false
        let timer = null
        const run = async function (first) {
          await load({ refresh: false })
          if (cancelled) return
          const delay = snapshotIsActive(snapshotRef.current) ? POLL_ACTIVE_MS : POLL_IDLE_MS
          timer = setTimeout(function () {
            timer = null
            void run(false)
          }, delay)
        }
        void run(true)
        return function () {
          cancelled = true
          aliveRef.current = false
          if (timer !== null) clearTimeout(timer)
          const controller = abortRef.current
          if (controller) {
            abortRef.current = null
            controller.abort()
          }
        }
      }, [load])

      return {
        snapshot: snapshot,
        status: status,
        error: error,
        refreshing: refreshing,
        load: load,
        applySnapshot: applySnapshot,
        markUnauthorized: markUnauthorized,
      }
    }

    /** One inline-confirmation slot for the whole page; Escape cancels it. */
    function useConfirm() {
      const [pending, setPending] = useState(null)
      const timerRef = useRef(null)

      const cancel = useCallback(function () {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setPending(null)
      }, [])

      const arm = useCallback(function (key) {
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        setPending(key)
        timerRef.current = setTimeout(function () {
          timerRef.current = null
          setPending(null)
        }, CONFIRM_CLEAR_MS)
      }, [])

      useEffect(function () {
        return function () {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current)
            timerRef.current = null
          }
        }
      }, [])

      useEffect(function () {
        if (pending === null) return undefined
        function onKeyDown(event) {
          if (event.key === 'Escape') cancel()
        }
        document.addEventListener('keydown', onKeyDown)
        return function () {
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [pending, cancel])

      return { pending: pending, arm: arm, cancel: cancel }
    }

    // ---------------------------------------------------------------------------
    // Presentation primitives.
    // ---------------------------------------------------------------------------
    const ICON_PATHS = {
      refresh: ['M13.4 8a5.4 5.4 0 1 1-1.6-3.8', 'M13.4 2.2v3h-3'],
      settings: [
        'M8 5.9a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2Z',
        'M8 1.8v1.6', 'M8 12.6v1.6', 'M1.8 8h1.6', 'M12.6 8h1.6',
        'M3.6 3.6l1.1 1.1', 'M11.3 11.3l1.1 1.1', 'M12.4 3.6l-1.1 1.1', 'M4.7 11.3l-1.1 1.1',
      ],
      close: ['M4.2 4.2l7.6 7.6', 'M11.8 4.2l-7.6 7.6'],
      open: [
        'M6.6 3.2H4.4A1.2 1.2 0 0 0 3.2 4.4v7.2a1.2 1.2 0 0 0 1.2 1.2h7.2a1.2 1.2 0 0 0 1.2-1.2V9.4',
        'M9.2 2.6h4.2v4.2',
        'M13.4 2.6 7.6 8.4',
      ],
      play: ['M5.4 3.6v8.8l7-4.4z'],
      warning: ['M8 2.6 14 13.4H2L8 2.6Z', 'M8 6.4v3.1', 'M8 11.4v.1'],
    }

    /** Small monochrome glyph; every surrounding control carries its own label. */
    function Icon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      const paths = ICON_PATHS[props.name] || []
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.4',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, paths.map(function (path, index) {
        return h('path', { key: index, d: path })
      }))
    }

    /** The sidebar entry and page brand mark: a flat GitLab tanuki-style glyph. */
    function GitLabIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 18
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M18 31.5 4.2 14.3l3.9-11.1L14 14.3h8l5.9-11.1 3.9 11.1z', fill: '#E24329' }),
        h('path', { d: 'M18 31.5 4.2 14.3h9.8z', fill: '#FC6D26' }),
        h('path', { d: 'M18 31.5 31.8 14.3h-9.8z', fill: '#FC6D26' }),
        h('path', { d: 'M4.2 14.3 8.1 3.2 14 14.3z', fill: '#FCA326' }),
        h('path', { d: 'M31.8 14.3 27.9 3.2 22 14.3z', fill: '#FCA326' }))
    }

    /** The page's single component-owned stylesheet; unmounting the page removes it. */
    function GlobalStyle() {
      return h('style', { 'data-glf-style': '1' }, CSS)
    }

    function Spinner() {
      return h('span', { className: 'glf-spinner', 'aria-hidden': 'true' })
    }

    function StatusChip(props) {
      const tone = props.tone || statusTone(props.status)
      const label = props.label !== undefined ? props.label : statusLabel(props.t, props.status)
      return h('span', { className: 'glf-chip', 'data-tone': tone },
        h('span', { className: 'glf-chip-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'glf-chip-text' }, label))
    }

    function Card(props) {
      const hasHead = props.title !== undefined || !!props.actions
      return h('section', { className: 'glf-card' + (props.className ? ' ' + props.className : '') },
        hasHead
          ? h('div', { className: 'glf-card-head' },
            h('div', { className: 'glf-card-head-main' },
              props.title !== undefined ? h('h2', { className: 'glf-card-title' }, props.title) : null,
              props.subtitle ? h('p', { className: 'glf-card-sub' }, props.subtitle) : null),
            props.actions ? h('div', { className: 'glf-card-actions' }, props.actions) : null)
          : null,
        props.children)
    }

    function EmptyState(props) {
      return h('div', { className: 'glf-empty' },
        h('p', { className: 'glf-empty-title' }, props.title),
        props.hint ? h('p', { className: 'glf-hint' }, props.hint) : null,
        props.action ? h('div', { className: 'glf-empty-action' }, props.action) : null)
    }

    /** A consequential action's inline confirmation; no window.confirm anywhere. */
    function InlineConfirm(props) {
      const question = props.question
      return h('span', { className: 'glf-confirm', role: 'group', 'aria-label': question },
        h('span', { className: 'glf-confirm-q' }, question),
        h('button', {
          type: 'button',
          className: 'glf-btn glf-btn-sm ' + (props.danger ? 'glf-btn-danger' : 'glf-btn-primary'),
          disabled: !!props.busy,
          autoFocus: true,
          onClick: props.onConfirm,
        }, props.busy ? props.t('common.processing') : props.t('common.confirm')),
        h('button', {
          type: 'button',
          className: 'glf-btn glf-btn-sm',
          disabled: !!props.busy,
          onClick: props.onCancel,
        }, props.t('common.cancel')))
    }

    function TextField(props) {
      const id = props.id
      const describedBy = [props.error ? id + '-error' : '', props.hint ? id + '-hint' : ''].filter(Boolean).join(' ') || undefined
      return h('div', { className: 'glf-field' },
        h('label', { className: 'glf-label', htmlFor: id }, props.label),
        h('input', {
          id: id,
          className: 'glf-input' + (props.mono ? ' glf-mono' : ''),
          type: props.type || 'text',
          value: props.value,
          placeholder: props.placeholder,
          autoComplete: props.autoComplete || 'off',
          spellCheck: false,
          inputMode: props.inputMode,
          min: props.min,
          step: props.step,
          disabled: !!props.disabled,
          'aria-invalid': props.error ? 'true' : undefined,
          'aria-describedby': describedBy,
          onChange: function (event) {
            props.onChange(event.target.value)
          },
        }),
        props.hint ? h('p', { id: id + '-hint', className: 'glf-hint' }, props.hint) : null,
        props.error ? h('p', { id: id + '-error', className: 'glf-field-error', role: 'alert' }, props.error) : null)
    }

    /**
     * Local checkout field: path input, directory picker/detect actions and a
     * branch selector at the input's top-right.
     */
    function WorkspaceField(props) {
      const { t, id, label, value, onChange, hint, error, disabled, workspace, busy, onPick, onInspect, onSwitchBranch } = props
      const branches = workspace && workspace.branches ? workspace.branches : {}
      const local = Array.isArray(branches.local) ? branches.local : []
      const remote = Array.isArray(branches.remote) ? branches.remote : []
      const current = workspace && workspace.currentBranch ? workspace.currentBranch : ''
      const options = local.slice()
      if (current && !options.includes(current)) options.unshift(current)
      const branchOptions = [
        h('option', { key: '__current', value: current }, current || t('workspace.noBranch')),
        ...options.filter(name => name !== current).map(name => h('option', { key: name, value: name }, name)),
        ...remote.map(name => h('option', { key: 'remote:' + name, value: name }, name + ' ↗')),
      ]
      const details = []
      if (workspace) {
        if (workspace.isGitRepo === false) {
          details.push(t('workspace.notGit', { error: workspace.error || t('common.unknown') }))
        } else if (workspace.remoteUrl) {
          details.push(t('workspace.remote', { url: workspace.remoteUrl }))
          if (workspace.hasGitlabConfig) details.push(t('workspace.ciConfig'))
        } else {
          details.push(t('workspace.noRemote'))
        }
      }
      return h('div', { className: 'glf-field' },
        h('div', { className: 'glf-field-head' },
          h('label', { className: 'glf-label', htmlFor: id }, label),
          h('div', { className: 'glf-field-tools' },
            h('button', {
              type: 'button',
              className: 'glf-link-btn',
              disabled: !!busy,
              onClick: onPick,
            }, busy ? t('workspace.picking') : t('workspace.pick')),
            h('button', {
              type: 'button',
              className: 'glf-link-btn',
              disabled: !!busy || !value,
              onClick: onInspect,
            }, t('workspace.detect')),
            h('label', { className: 'glf-branch' }, t('workspace.branch'),
              h('select', {
                className: 'glf-select glf-select-branch',
                value: current,
                disabled: !!busy || !workspace || workspace.isGitRepo !== true,
                'aria-label': t('workspace.branch'),
                onChange: function (event) {
                  if (event.target.value && event.target.value !== current) onSwitchBranch(event.target.value)
                },
              }, branchOptions)))),
        h('input', {
          id: id,
          className: 'glf-input glf-mono',
          type: 'text',
          value: value,
          placeholder: t('workspace.placeholder'),
          spellCheck: false,
          disabled: !!disabled,
          'aria-invalid': error ? 'true' : undefined,
          onChange: function (event) { onChange(event.target.value) },
        }),
        details.length ? h('p', { className: 'glf-hint' }, details.join(' · ')) : null,
        hint ? h('p', { className: 'glf-hint' }, hint) : null,
        error ? h('p', { className: 'glf-field-error', role: 'alert' }, error) : null)
    }

    /** Password/token input with a show/hide eye toggle. */
    function SecretField(props) {
      const [visible, setVisible] = useState(false)
      const id = props.id
      const describedBy = [props.error ? id + '-error' : '', props.hint ? id + '-hint' : ''].filter(Boolean).join(' ') || undefined
      const label = visible ? props.t('common.hideSecret') : props.t('common.showSecret')
      const eye = [
        h('path', { key: 'eye', d: 'M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z' }),
        h('circle', { key: 'pupil', cx: 12, cy: 12, r: 3 }),
      ]
      if (visible) eye.push(h('line', { key: 'slash', x1: 3, y1: 3, x2: 21, y2: 21 }))
      return h('div', { className: 'glf-field' },
        h('div', { className: 'glf-field-head' },
          h('label', { className: 'glf-label', htmlFor: id }, props.label),
          h('button', {
            type: 'button',
            className: 'glf-secret-toggle',
            'aria-label': label,
            'aria-pressed': visible ? 'true' : 'false',
            title: label,
            onClick: function () { setVisible(function (value) { return !value }) },
          }, h('svg', {
            width: 16,
            height: 16,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          }, eye))),
        h('input', {
          id: id,
          className: 'glf-input',
          type: visible ? 'text' : 'password',
          value: props.value,
          placeholder: props.placeholder,
          autoComplete: props.autoComplete || 'off',
          spellCheck: false,
          disabled: !!props.disabled,
          'aria-invalid': props.error ? 'true' : undefined,
          'aria-describedby': describedBy,
          onChange: function (event) { props.onChange(event.target.value) },
        }),
        props.hint ? h('p', { id: id + '-hint', className: 'glf-hint' }, props.hint) : null,
        props.error ? h('p', { id: id + '-error', className: 'glf-field-error', role: 'alert' }, props.error) : null)
    }

    function SwitchField(props) {      return h('div', { className: 'glf-field glf-field-switch' },
        h('label', { className: 'glf-switch', htmlFor: props.id },
          h('input', {
            id: props.id,
            type: 'checkbox',
            role: 'switch',
            'aria-checked': props.checked ? 'true' : 'false',
            checked: !!props.checked,
            disabled: !!props.disabled,
            onChange: function (event) {
              props.onChange(event.target.checked)
            },
          }),
          h('span', { className: 'glf-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'glf-switch-thumb' })),
          h('span', { className: 'glf-switch-text' }, props.label)),
        props.hint ? h('p', { className: 'glf-hint' }, props.hint) : null)
    }

    function StateCard(props) {
      return h('div', { className: 'glf-card glf-state-card' },
        props.loading ? h(Spinner) : null,
        h('h2', { className: 'glf-state-title' }, props.title),
        props.hint ? h('p', { className: 'glf-hint' }, props.hint) : null,
        props.action ? h('div', { className: 'glf-state-action' }, props.action) : null)
    }

    // ---------------------------------------------------------------------------
    // Small data helpers shared by the tabs.
    // ---------------------------------------------------------------------------
    function connectionText(t, connection) {
      if (!connection) return t('header.notConnected')
      const project = typeof connection.projectPath === 'string' && connection.projectPath
        ? connection.projectPath
        : (connection.projectName || '')
      const username = typeof connection.username === 'string' ? connection.username : ''
      if (project) return t('header.connectionLine', { project: project, username: username })
      if (username) return '@' + username
      return t('header.notConnected')
    }

    function collectJobs(stages) {
      const map = {}
      if (!Array.isArray(stages)) return map
      for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
        const stage = stages[stageIndex]
        const jobs = stage && Array.isArray(stage.jobs) ? stage.jobs : []
        for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
          const job = jobs[jobIndex]
          if (job && job.id !== undefined && job.id !== null) map[String(job.id)] = job
        }
      }
      return map
    }

    function stageCounts(stage) {
      const jobs = stage && Array.isArray(stage.jobs) ? stage.jobs : []
      let done = 0
      let failed = 0
      for (let index = 0; index < jobs.length; index += 1) {
        const job = jobs[index]
        if (!job) continue
        if (job.status === 'success' || job.status === 'skipped') done += 1
        if (job.status === 'failed' || job.status === 'canceled') failed += 1
      }
      return { done: done, failed: failed, total: jobs.length }
    }

    function stageDisplayName(stages, id) {
      if (!id) return ''
      if (Array.isArray(stages)) {
        for (let index = 0; index < stages.length; index += 1) {
          const stage = stages[index]
          if (stage && stage.id === id) return stage.label || stage.id
        }
      }
      return id
    }

    function jobDurationText(t, job) {
      if (!job) return t('common.none')
      if (typeof job.duration === 'number') return formatDurationSeconds(t, job.duration)
      if (job.status === 'running') return t('status.running')
      return t('common.none')
    }

    function artifactHref(jobId, path) {
      return API + '/artifact?jobId=' + encodeURIComponent(String(jobId)) + '&path=' + encodeURIComponent(path || '')
    }

    function mrStateTone(state) {
      if (state === 'opened') return 'running'
      if (state === 'merged') return 'success'
      return 'idle'
    }

    // ---------------------------------------------------------------------------
    // Login gate: the whole tab body while no connection is stored.
    // ---------------------------------------------------------------------------
    function LoginGate(props) {
      const { t, snapshot, applySnapshot, markUnauthorized, notify } = props
      const initialWorkspace = snapshot && snapshot.workspace ? snapshot.workspace : null
      const [form, setForm] = useState({ repoUrl: '', username: '', password: '', token: '', insecureTls: false, serviceUrl: '', projectPath: '' })
      const [workspaceDraft, setWorkspaceDraft] = useState(initialWorkspace ? initialWorkspace.path || '' : '')
      const [workspaceBusy, setWorkspaceBusy] = useState(false)
      const workspace = snapshot && snapshot.workspace ? snapshot.workspace : null
      const [showToken, setShowToken] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [errors, setErrors] = useState({})
      const [banner, setBanner] = useState(null)
      const [notice, setNotice] = useState(null)
      const [submitting, setSubmitting] = useState(false)
      const aliveRef = useRef(true)

      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
        }
      }, [])

      function updateField(name, value) {
        setForm(function (previous) {
          const next = Object.assign({}, previous)
          next[name] = value
          return next
        })
        setErrors(function (previous) {
          if (!previous[name]) return previous
          const next = Object.assign({}, previous)
          delete next[name]
          return next
        })
        setBanner(null)
      }

      async function pickWorkspace(path) {
        if (workspaceBusy) return
        setWorkspaceBusy(true)
        setBanner(null)
        setNotice(null)
        try {
          const value = await postAction('pick_workspace', path ? { path: path } : {})
          if (!aliveRef.current) return
          if (value && value.snapshot) applySnapshot(value.snapshot)
          const next = value && value.workspace ? value.workspace : null
          if (next) {
            setWorkspaceDraft(next.path || '')
            if (next.repoUrl) {
              updateField('repoUrl', next.repoUrl)
              setNotice(t('workspace.detected'))
            } else {
              setBanner(t('workspace.noRemote'))
            }
          } else if (value && value.message) {
            setBanner(value.message)
          }
        } catch (cause) {
          if (!aliveRef.current) return
          if (cause && cause.code === 'unauthorized') {
            markUnauthorized()
            return
          }
          setBanner(actionErrorText(t, cause))
        } finally {
          if (aliveRef.current) setWorkspaceBusy(false)
        }
      }

      async function switchWorkspaceBranch(branch) {
        if (workspaceBusy) return
        setWorkspaceBusy(true)
        setBanner(null)
        try {
          const value = await postAction('switch_branch', { branch: branch })
          if (!aliveRef.current) return
          if (value && value.snapshot) applySnapshot(value.snapshot)
          setNotice((value && value.message) || t('workspace.branchSwitched', { branch: branch }))
        } catch (cause) {
          if (!aliveRef.current) return
          if (cause && cause.code === 'unauthorized') {
            markUnauthorized()
            return
          }
          setBanner(actionErrorText(t, cause))
        } finally {
          if (aliveRef.current) setWorkspaceBusy(false)
        }
      }

      function validate() {
        const next = {}
        if (!form.repoUrl.trim()) next.repoUrl = t('error.repoUrlRequired')
        if (!form.username.trim()) next.username = t('error.usernameRequired')
        if (!form.password && !form.token) next.password = t('error.credentialRequired')
        setErrors(next)
        return Object.keys(next).length === 0
      }

      async function onSubmit(event) {
        event.preventDefault()
        if (submitting) return
        if (!validate()) return
        const payload = { repoUrl: form.repoUrl.trim(), username: form.username.trim(), insecureTls: !!form.insecureTls }
        if (form.serviceUrl.trim()) payload.serviceUrl = form.serviceUrl.trim()
        if (form.projectPath.trim()) payload.projectPath = form.projectPath.trim()
        if (form.password) payload.password = form.password
        if (form.token) payload.token = form.token
        setSubmitting(true)
        setBanner(null)
        try {
          const value = await postAction('login', payload)
          if (!aliveRef.current) return
          if (value && value.snapshot) applySnapshot(value.snapshot)
          notify('success', (value && value.message) || t('login.success'))
        } catch (cause) {
          if (!aliveRef.current) return
          if (cause && cause.code === 'unauthorized') {
            markUnauthorized()
            return
          }
          setBanner(actionErrorText(t, cause))
          if (cause && (cause.code === 'auth-failed' || cause.code === 'invalid-credentials')) {
            setErrors(function (previous) {
              const next = Object.assign({}, previous)
              next.password = t('error.credentialsRejected')
              return next
            })
          }
        } finally {
          if (aliveRef.current) setSubmitting(false)
        }
      }

      return h('div', { className: 'glf-login-wrap' },
        h('form', { className: 'glf-card glf-login-card', onSubmit: onSubmit },
          h('h2', { className: 'glf-login-title' }, t('login.title')),
          h('p', { className: 'glf-hint' }, t('login.description')),
          h('p', { className: 'glf-hint' }, t('workspace.loginHint')),
          banner ? h('p', { className: 'glf-banner-error', role: 'alert' }, banner) : null,
          notice ? h('p', { className: 'glf-hint', role: 'status' }, notice) : null,
          h(WorkspaceField, {
            t: t,
            id: 'glf-login-workspace',
            label: t('workspace.localPath'),
            value: workspaceDraft,
            onChange: setWorkspaceDraft,
            workspace: workspace,
            busy: workspaceBusy,
            onPick: function () { void pickWorkspace() },
            onInspect: function () { if (workspaceDraft.trim()) void pickWorkspace(workspaceDraft.trim()) },
            onSwitchBranch: function (branch) { void switchWorkspaceBranch(branch) },
          }),
          h(TextField, {
            id: 'glf-login-repo-url',
            label: t('login.repoUrl'),
            value: form.repoUrl,
            onChange: function (value) { updateField('repoUrl', value) },
            placeholder: t('login.repoUrlPlaceholder'),
            error: errors.repoUrl,
            type: 'url',
            autoComplete: 'url',
          }),
          h(TextField, {
            id: 'glf-login-username',
            label: t('login.username'),
            value: form.username,
            onChange: function (value) { updateField('username', value) },
            error: errors.username,
            autoComplete: 'username',
          }),
          h(SecretField, {
            t: t,
            id: 'glf-login-password',
            label: t('login.password'),
            value: form.password,
            onChange: function (value) { updateField('password', value) },
            error: errors.password,
            autoComplete: 'current-password',
          }),
          showToken
            ? h(TextField, {
              id: 'glf-login-token',
              label: t('login.token'),
              value: form.token,
              onChange: function (value) { updateField('token', value) },
              type: 'password',
              autoComplete: 'off',
            })
            : null,
          h('button', {
            type: 'button',
            className: 'glf-link-btn',
            'aria-expanded': showToken ? 'true' : 'false',
            'aria-controls': showToken ? 'glf-login-token' : undefined,
            onClick: function () { setShowToken(function (value) { return !value }) },
          }, showToken ? t('login.tokenHide') : t('login.tokenToggle')),
          h('button', {
            type: 'button',
            className: 'glf-link-btn',
            'aria-expanded': showAdvanced ? 'true' : 'false',
            'aria-controls': showAdvanced ? 'glf-login-advanced' : undefined,
            onClick: function () { setShowAdvanced(function (value) { return !value }) },
          }, showAdvanced ? t('login.advancedHide') : t('login.advanced')),
          showAdvanced
            ? h('div', { id: 'glf-login-advanced', className: 'glf-advanced' },
              h('p', { className: 'glf-hint' }, t('login.advancedHint')),
              h(TextField, {
                id: 'glf-login-service-url',
                label: t('login.serviceUrl'),
                value: form.serviceUrl,
                onChange: function (value) { updateField('serviceUrl', value) },
                placeholder: t('login.serviceUrlPlaceholder'),
                autoComplete: 'url',
              }),
              h(TextField, {
                id: 'glf-login-project-path',
                label: t('login.projectPath'),
                value: form.projectPath,
                onChange: function (value) { updateField('projectPath', value) },
                placeholder: t('login.projectPathPlaceholder'),
              }))
            : null,
          h(SwitchField, {
            id: 'glf-login-insecure',
            label: t('login.insecureTls'),
            checked: form.insecureTls,
            onChange: function (value) { updateField('insecureTls', value) },
            hint: t('login.insecureTlsHint'),
          }),
          h('button', {
            type: 'submit',
            className: 'glf-btn glf-btn-primary glf-btn-block',
            disabled: submitting,
          }, submitting ? t('login.working') : t('login.submit'))))
    }

    // ---------------------------------------------------------------------------
    // Job log drawer: 2 s polling while the job is active, ANSI stripped, capped.
    // ---------------------------------------------------------------------------
    function JobLogDrawer(props) {
      const { t, job, onClose } = props
      const [log, setLog] = useState({ text: '', status: '', truncated: false, loading: true, error: null })
      const boxRef = useRef(null)
      const stickRef = useRef(true)
      const aliveRef = useRef(true)
      const jobStatusRef = useRef(job && job.status ? job.status : '')
      const jobId = job && job.id !== undefined && job.id !== null ? job.id : null

      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
        }
      }, [])

      useEffect(function () {
        jobStatusRef.current = job && job.status ? job.status : ''
      }, [job])

      useEffect(function () {
        if (jobId === null) return undefined
        let cancelled = false
        let timer = null
        let controller = null
        stickRef.current = true
        setLog({ text: '', status: jobStatusRef.current, truncated: false, loading: true, error: null })
        const tick = async function () {
          controller = newController()
          try {
            const value = await loadJobLog(jobId, controller ? controller.signal : undefined)
            if (cancelled) return
            const payload = value || {}
            const prepared = prepareLogText(payload.text, payload.truncated)
            setLog({ text: prepared.text, status: payload.status || '', truncated: prepared.truncated, loading: false, error: null })
            if (!isActiveJobStatus(payload.status || jobStatusRef.current)) return
          } catch (cause) {
            if (cancelled) return
            if (isAbortError(cause)) return
            setLog(function (previous) {
              return { text: previous.text, status: previous.status, truncated: previous.truncated, loading: false, error: cause }
            })
            return
          }
          if (cancelled) return
          timer = setTimeout(function () {
            timer = null
            void tick()
          }, JOB_LOG_INTERVAL_MS)
        }
        void tick()
        return function () {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
          if (controller) controller.abort()
        }
      }, [jobId])

      useEffect(function () {
        const node = boxRef.current
        if (!node) return
        if (stickRef.current) node.scrollTop = node.scrollHeight
      }, [log.text])

      function onScroll(event) {
        const node = event.currentTarget
        stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
      }

      const status = log.status || (job && job.status) || 'idle'
      const displayed = log.text || (log.loading ? t('job.logLoading') : t('job.logEmpty'))
      return h('section', { className: 'glf-log-drawer', 'aria-label': t('job.logTitle') },
        h('div', { className: 'glf-card-head' },
          h('div', { className: 'glf-log-head-main' },
            h('h2', { className: 'glf-card-title' }, (job && job.name) || t('job.logTitle')),
            h(StatusChip, { t: t, status: status }),
            job && job.stage ? h('span', { className: 'glf-meta' }, t('job.stage') + ' ' + job.stage) : null),
          h('div', { className: 'glf-log-head-actions' },
            job && job.webUrl
              ? h('a', { className: 'glf-btn glf-btn-sm', href: job.webUrl, target: '_blank', rel: 'noreferrer noopener' }, t('common.openGitLab'))
              : null,
            h('button', {
              type: 'button',
              className: 'glf-icon-btn',
              'aria-label': t('common.close'),
              title: t('common.close'),
              onClick: onClose,
            }, h(Icon, { name: 'close', size: 14 })))),
        h('div', { className: 'glf-logbox', ref: boxRef, onScroll: onScroll },
          h('pre', { className: 'glf-log', tabIndex: 0, 'aria-label': t('job.logTitle') }, displayed)),
        log.truncated ? h('p', { className: 'glf-hint' }, t('job.logTruncated')) : null,
        log.error
          ? h('p', { className: 'glf-field-error' }, t('error.withHint', {
            hint: t('job.logError'),
            message: log.error.message ? String(log.error.message) : t('error.unknown'),
          }))
          : null)
    }

    // ---------------------------------------------------------------------------
    // Pipeline card: recent-pipeline selector and the stage/job board.
    // ---------------------------------------------------------------------------
    function PipelineCard(props) {
      const { t, snapshot, busy, confirm, runAction, canManageJobs, onSelectJob } = props
      const pipeline = snapshot && snapshot.pipeline ? snapshot.pipeline : null
      const recent = Array.isArray(snapshot && snapshot.recentPipelines) ? snapshot.recentPipelines : []
      const busyNow = busy !== null
      const workflowRunning = !!(snapshot && snapshot.workflow && snapshot.workflow.state === 'running')

      if (!pipeline) {
        const waitingForCi = snapshot && snapshot.mr
        return h(Card, { title: t('pipeline.title') },
          h(EmptyState, {
            title: waitingForCi ? t('pipeline.waitingTitle') : t('pipeline.emptyTitle'),
            hint: waitingForCi ? t('pipeline.waitingHint') : t('pipeline.emptyHint'),
            action: waitingForCi && snapshot.mr.webUrl
              ? h('a', {
                className: 'glf-btn glf-btn-sm',
                href: snapshot.mr.webUrl,
                target: '_blank',
                rel: 'noreferrer noopener',
              }, t('pipeline.openMr'))
              : null,
          }))
      }

      const stages = Array.isArray(pipeline.stages) ? pipeline.stages : []

      function renderJob(job) {
        const tone = statusTone(job.status)
        const showTag = job.status !== 'success' && job.status !== 'skipped'
        const canCancel = canManageJobs && (job.status === 'running' || job.status === 'pending' || job.status === 'created' || job.status === 'preparing')
        const canRetry = canManageJobs && (job.status === 'failed' || job.status === 'canceled')
        const canPlay = canManageJobs && (job.status === 'manual' || (job.manual === true && job.status === 'created'))
        const logAvailable = job.hasTrace !== false
        const actions = [
          h('button', {
            key: 'log',
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-mini',
            disabled: !logAvailable,
            title: logAvailable ? undefined : t('job.logUnavailable'),
            onClick: function () { onSelectJob(job.id) },
          }, t('job.log')),
        ]
        if (canCancel) {
          actions.push(h('button', {
            key: 'cancel',
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-mini glf-btn-danger',
            disabled: busyNow,
            onClick: function () { runAction('job-cancel-' + job.id, 'job_action', { jobId: job.id, operation: 'cancel' }) },
          }, t('job.cancel')))
        }
        if (canRetry) {
          actions.push(h('button', {
            key: 'retry',
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-mini',
            disabled: busyNow,
            onClick: function () { runAction('job-retry-' + job.id, 'job_action', { jobId: job.id, operation: 'retry' }) },
          }, t('job.retry')))
        }
        if (canPlay) {
          actions.push(h('button', {
            key: 'play',
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-mini',
            disabled: busyNow,
            onClick: function () { runAction('job-play-' + job.id, 'job_action', { jobId: job.id, operation: 'play' }) },
          }, t('job.play')))
        }
        return h('li', { key: job.id, className: 'glf-job' },
          h('div', { className: 'glf-job-top' },
            h('span', { className: 'glf-dot', 'data-tone': tone, 'aria-hidden': 'true' }),
            h('span', { className: 'glf-job-name' }, job.name || t('common.unknown')),
            h('span', { className: 'glf-sr' }, statusLabel(t, job.status)),
            showTag ? h('span', { className: 'glf-tag', 'data-tone': tone }, statusLabel(t, job.status)) : null),
          h('div', { className: 'glf-job-meta' },
            h('span', { className: 'glf-meta' }, t('job.duration') + ' ' + jobDurationText(t, job)),
            job.allowFailure === true && (job.status === 'failed' || job.status === 'manual')
              ? h('span', { className: 'glf-meta' }, t('job.allowedFailure'))
              : null,
            job.manual === true && job.status !== 'manual'
              ? h('span', { className: 'glf-meta' }, t('job.manual'))
              : null),
          h('div', { className: 'glf-job-actions' }, actions))
      }

      const board = h('div', { className: 'glf-stages' }, stages.map(function (stage, stageIndex) {
        const name = stage && stage.name ? stage.name : t('common.unknown')
        const counts = stageCounts(stage)
        const jobs = stage && Array.isArray(stage.jobs) ? stage.jobs : []
        return h('div', { key: (stage && stage.name ? stage.name : 'stage') + '-' + stageIndex, className: 'glf-stage' },
          h('div', { className: 'glf-stage-head' },
            h('span', { className: 'glf-stage-name' }, name),
            h('span', { className: 'glf-stage-counts' }, t('pipeline.stageCount', { done: String(counts.done), total: String(counts.total) })),
            counts.failed > 0
              ? h('span', { className: 'glf-stage-counts glf-error-text' }, t('pipeline.stageFailed', { count: String(counts.failed) }))
              : null),
          jobs.length
            ? h('ul', { className: 'glf-jobs' }, jobs.map(function (job) { return renderJob(job) }))
            : h('p', { className: 'glf-hint' }, t('pipeline.noJobs')))
      }))

      const selectable = recent.slice()
      const hasCurrent = selectable.some(function (entry) {
        return entry && String(entry.id) === String(pipeline.id)
      })
      if (!hasCurrent && pipeline.id !== undefined && pipeline.id !== null) {
        selectable.unshift({ id: pipeline.id, status: pipeline.status, ref: pipeline.ref })
      }
      const selectValue = pipeline.id !== undefined && pipeline.id !== null ? String(pipeline.id) : ''
      const selector = selectable.length > 0
        ? h('select', {
          key: 'selector',
          className: 'glf-select',
          style: { width: 'auto', maxWidth: '260px' },
          'aria-label': t('pipeline.select'),
          value: selectValue,
          disabled: busyNow,
          onChange: function (event) {
            const value = event.target.value
            if (!value) return
            const pipelineId = Number(value)
            if (!isFinite(pipelineId) || pipelineId <= 0) return
            runAction('select-pipeline', 'select_pipeline', { pipelineId: pipelineId })
          },
        }, selectable.map(function (entry) {
          return h('option', { key: entry.id, value: String(entry.id) },
            '#' + entry.id + ' · ' + statusLabel(t, entry.status) + (entry.ref ? ' · ' + entry.ref : ''))
        }))
        : null

      const retryArmed = confirm.pending === 'pipeline-retry'
      const canRetryPipeline = canManageJobs && (pipeline.status === 'failed' || pipeline.status === 'canceled')
      const retryControl = canRetryPipeline
        ? (retryArmed
          ? h(InlineConfirm, {
            key: 'retry-confirm',
            t: t,
            question: t('pipeline.retryPipelineConfirm'),
            danger: true,
            busy: busyNow,
            onCancel: confirm.cancel,
            onConfirm: function () {
              confirm.cancel()
              runAction('pipeline-retry', 'retry_pipeline', { pipelineId: pipeline.id })
            },
          })
          : h('button', {
            key: 'retry',
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-btn-danger',
            disabled: busyNow,
            onClick: function () { confirm.arm('pipeline-retry') },
          }, t('pipeline.retryPipeline')))
        : null

      const openLink = pipeline.webUrl
        ? h('a', {
          key: 'open',
          className: 'glf-btn glf-btn-sm',
          href: pipeline.webUrl,
          target: '_blank',
          rel: 'noreferrer noopener',
        }, t('pipeline.open'))
        : null
      const meta = h('div', { className: 'glf-meta-line', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } },
        h('span', { className: 'glf-meta glf-mono' }, t('pipeline.id', { id: String(pipeline.id) })),
        h('span', { className: 'glf-meta glf-mono' }, t('pipeline.meta', {
          ref: pipeline.ref || t('common.none'),
          sha: shortSha(pipeline.sha) || t('common.none'),
        })),
        pipeline.createdAt ? h('span', { className: 'glf-meta' }, formatDate(t, pipeline.createdAt)) : null)

      return h(Card, {
        title: t('pipeline.title'),
        actions: [
          h(StatusChip, { key: 'status', t: t, status: pipeline.status }),
          selector,
          openLink,
          retryControl,
        ].filter(Boolean),
      }, meta, board)
    }

    // ---------------------------------------------------------------------------
    // Merge request card shared by the overview and the merge-request tab.
    // ---------------------------------------------------------------------------
    function MergeRequestCard(props) {
      const { t, snapshot, busy, confirm, runAction } = props
      const mr = snapshot && snapshot.mr ? snapshot.mr : null
      const capabilities = snapshot && snapshot.capabilities ? snapshot.capabilities : {}
      const busyNow = busy !== null
      const workflowRunning = !!(snapshot && snapshot.workflow && snapshot.workflow.state === 'running')

      if (!mr) {
        return h(Card, { title: t('mr.title') },
          h(EmptyState, { title: t('mr.noneTitle'), hint: t('mr.noneHint') }))
      }

      const canMerge = capabilities.canMerge === true && mr.state === 'opened' && mr.hasConflicts !== true
      const mergeArmed = confirm.pending === 'merge'
      const mergeControl = mergeArmed
        ? h(InlineConfirm, {
          t: t,
          question: t('mr.mergeConfirm'),
          danger: true,
          busy: busyNow,
          onCancel: confirm.cancel,
          onConfirm: function () {
            confirm.cancel()
            const payload = { iid: mr.iid }
            if (mr.sha) payload.sha = mr.sha
            runAction('merge', 'merge_mr', payload)
          },
        })
        : h('button', {
          type: 'button',
          className: 'glf-btn glf-btn-sm glf-btn-primary',
          disabled: busyNow || !canMerge,
          onClick: function () {
            if (!canMerge) return
            confirm.arm('merge')
          },
        }, t('mr.merge'))

      function fact(label, value) {
        return h('div', { key: label, className: 'glf-fact' },
          h('dt', { className: 'glf-fact-label' }, label),
          h('dd', { className: 'glf-fact-value' }, value))
      }

      return h(Card, { title: t('mr.title') },
        h('div', { className: 'glf-mr-top' },
          h('div', { className: 'glf-mr-title-row' },
            h('h3', { className: 'glf-mr-title' }, mr.title || t('mr.title')),
            h('span', { className: 'glf-meta glf-mono' }, t('mr.iid', { iid: String(mr.iid) })),
            h(StatusChip, { t: t, status: mr.state, label: mrStateLabel(t, mr.state), tone: mrStateTone(mr.state) }),
            mr.hasConflicts
              ? h(StatusChip, { t: t, status: 'failed', label: t('mr.conflicts'), tone: 'error' })
              : h(StatusChip, { t: t, status: 'success', label: t('mr.noConflicts'), tone: 'success' })),
          h('div', { className: 'glf-card-actions' },
            mr.webUrl
              ? h('a', { className: 'glf-btn glf-btn-sm', href: mr.webUrl, target: '_blank', rel: 'noreferrer noopener' }, t('mr.open'))
              : null,
            mergeControl)),
        h('p', { className: 'glf-hint-text glf-mono' }, t('mr.branches', {
          source: mr.sourceBranch || t('common.none'),
          target: mr.targetBranch || t('common.none'),
        })),
        h('dl', { className: 'glf-facts' },
          fact(t('mr.stateLabel'), mrStateLabel(t, mr.state)),
          fact(t('mr.mergeStatus'), mr.detailedMergeStatus || mr.mergeStatus || t('common.unknown')),
          fact(t('mr.headSha'), shortSha(mr.sha) || t('common.none')),
          fact(t('mr.author'), mr.author || t('common.unknown')),
          fact(t('mr.pipeline'), mr.pipeline ? statusLabel(t, mr.pipeline.status) : t('common.none')),
          fact(t('mr.updated'), formatDate(t, mr.updatedAt))),
        h('p', { className: 'glf-hint' }, snapshot.config && snapshot.config.autoMerge === false ? t('mr.autoMergeOff') : t('mr.autoMerge')),
        mr.state === 'opened' && !canMerge ? h('p', { className: 'glf-hint' }, t('mr.mergeDisabled')) : null)
    }

    // ---------------------------------------------------------------------------
    // Smoke summary on the overview.
    // ---------------------------------------------------------------------------
    function SmokeSummaryCard(props) {
      const { t, snapshot, onViewFull } = props
      const smoke = snapshot && snapshot.smoke ? snapshot.smoke : {}
      const output = cleanLogText(typeof smoke.output === 'string' ? smoke.output : '')
      const shown = output ? tailLines(output, 20) : ''
      return h(Card, {
        title: t('overview.smokeTitle'),
        actions: h('button', { type: 'button', className: 'glf-btn glf-btn-sm', onClick: onViewFull }, t('overview.smokeViewFull')),
      },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } },
          h(StatusChip, { t: t, status: smoke.status || 'idle' }),
          h('code', { className: 'glf-code' }, smoke.command || t('common.none')),
          typeof smoke.durationMs === 'number'
            ? h('span', { className: 'glf-meta' }, t('smoke.duration') + ' ' + formatDurationMs(t, smoke.durationMs))
            : null,
          typeof smoke.exitCode === 'number'
            ? h('span', { className: 'glf-meta' }, t('overview.smokeExit', { code: String(smoke.exitCode) }))
            : null),
        shown ? h('pre', { className: 'glf-log glf-summary-log' }, shown) : h('p', { className: 'glf-hint' }, t('smoke.empty')),
        smoke.error ? h('p', { className: 'glf-field-error' }, t('smoke.errorLabel') + ' ' + String(smoke.error)) : null,
        smoke.truncated ? h('p', { className: 'glf-hint' }, t('smoke.truncated')) : null)
    }

    // ---------------------------------------------------------------------------
    // Overview tab.
    // ---------------------------------------------------------------------------
    function OverviewTab(props) {
      const { t, snapshot, busy, confirm, runAction, notify, goToTab } = props
      const [selectedJobId, setSelectedJobId] = useState(null)
      const [dismissedDiagnostics, setDismissedDiagnostics] = useState('')
      const workflow = snapshot && snapshot.workflow ? snapshot.workflow : {}
      const config = snapshot && snapshot.config ? snapshot.config : {}
      const pipeline = snapshot && snapshot.pipeline ? snapshot.pipeline : null
      const mr = snapshot && snapshot.mr ? snapshot.mr : null
      const capabilities = snapshot && snapshot.capabilities ? snapshot.capabilities : {}
      const stages = Array.isArray(workflow.stages) ? workflow.stages : []
      const state = workflow.state || 'idle'
      const busyNow = busy !== null
      const workflowRunning = !!(snapshot && snapshot.workflow && snapshot.workflow.state === 'running')
      const canStartFlow = capabilities.canStartFlow !== false
      const canManageJobs = capabilities.canManageJobs !== false
      const jobMap = useMemo(function () {
        return collectJobs(pipeline && pipeline.stages)
      }, [pipeline])
      useEffect(function () {
        if (selectedJobId === null) return
        if (jobMap[String(selectedJobId)]) return
        setSelectedJobId(null)
      }, [selectedJobId, jobMap])
      const selectedJob = selectedJobId === null ? null : jobMap[String(selectedJobId)] || null

      function flowProblem() {
        const repoPath = typeof config.repoPath === 'string' ? config.repoPath.trim() : ''
        if (!repoPath) return t('error.repoPathRequired')
        const smokeCommand = typeof config.smokeCommand === 'string' ? config.smokeCommand.trim() : ''
        if (!smokeCommand) return t('error.smokeRequired')
        return null
      }

      function armFlow(key) {
        const problem = flowProblem()
        if (problem) {
          notify('error', problem)
          goToTab('settings')
          return
        }
        confirm.arm(key)
      }

      const awaiting = workflow.awaitingFix || null
      const showAwaiting = state === 'awaiting-fix' || !!awaiting
      const startVisible = state === 'idle' || state === 'succeeded' || state === 'failed' || state === 'aborted'

      function makeStart() {
        if (!startVisible) return null
        if (confirm.pending === 'start') {
          return h(InlineConfirm, {
            key: 'start-confirm',
            t: t,
            question: t('action.startConfirm'),
            busy: busyNow,
            onCancel: confirm.cancel,
            onConfirm: function () {
              confirm.cancel()
              runAction('start', 'start_flow', {})
            },
          })
        }
        return h('button', {
          key: 'start',
          type: 'button',
          className: 'glf-btn glf-btn-sm glf-btn-primary',
          disabled: busyNow || !canStartFlow,
          onClick: function () { armFlow('start') },
        }, t('action.start'))
      }

      function makeContinue() {
        if (!showAwaiting) return null
        if (confirm.pending === 'continue') {
          return h(InlineConfirm, {
            key: 'continue-confirm',
            t: t,
            question: t('action.continueConfirm'),
            busy: busyNow,
            onCancel: confirm.cancel,
            onConfirm: function () {
              confirm.cancel()
              runAction('continue', 'continue_flow', {})
            },
          })
        }
        return h('button', {
          key: 'continue',
          type: 'button',
          className: 'glf-btn glf-btn-sm glf-btn-primary',
          disabled: busyNow,
          onClick: function () { armFlow('continue') },
        }, t('action.continue'))
      }

      function makeAbort() {
        if (state !== 'running') return null
        if (confirm.pending === 'abort') {
          return h(InlineConfirm, {
            key: 'abort-confirm',
            t: t,
            question: t('action.abortConfirm'),
            danger: true,
            busy: busyNow,
            onCancel: confirm.cancel,
            onConfirm: function () {
              confirm.cancel()
              runAction('abort', 'abort_flow', {})
            },
          })
        }
        return h('button', {
          key: 'abort',
          type: 'button',
          className: 'glf-btn glf-btn-sm glf-btn-danger',
          disabled: busyNow,
          onClick: function () { confirm.arm('abort') },
        }, t('action.abort'))
      }

      function makeRestart() {
        if (!showAwaiting) return null
        if (confirm.pending === 'restart') {
          return h(InlineConfirm, {
            key: 'restart-confirm',
            t: t,
            question: t('action.restartConfirm'),
            danger: true,
            busy: busyNow,
            onCancel: confirm.cancel,
            onConfirm: function () {
              confirm.cancel()
              runAction('restart', 'start_flow', {})
            },
          })
        }
        return h('button', {
          key: 'restart',
          type: 'button',
          className: 'glf-btn glf-btn-sm',
          disabled: busyNow,
          onClick: function () { confirm.arm('restart') },
        }, t('action.restart'))
      }

      const smokeControl = h('button', {
        key: 'run-smoke',
        type: 'button',
        className: 'glf-btn glf-btn-sm',
        disabled: busyNow,
        onClick: function () { runAction('run-smoke', 'run_smoke', {}) },
      }, t('action.runSmoke'))
      const refreshControl = h('button', {
        key: 'refresh',
        type: 'button',
        className: 'glf-btn glf-btn-sm',
        disabled: busyNow,
        onClick: function () { runAction('refresh', 'refresh', {}) },
      }, t('action.refresh'))

      const flowStrip = stages.length
        ? h('div', { key: 'flow-strip', className: 'glf-flow' }, stages.map(function (stage, index) {
          const stageStatus = stage && stage.status ? stage.status : 'pending'
          return h('div', {
            key: (stage && stage.id) || 'stage-' + index,
            className: 'glf-step',
            'data-tone': statusTone(stageStatus),
          },
            h('div', { className: 'glf-step-top' },
              h('span', { className: 'glf-dot', 'data-tone': statusTone(stageStatus), 'aria-hidden': 'true' }),
              h('span', { className: 'glf-step-label' }, (stage && (stage.label || stage.id)) || t('common.unknown'))),
            stage && stage.detail ? h('span', { className: 'glf-step-detail' }, stage.detail) : null,
            h('span', { className: 'glf-sr' }, statusLabel(t, stage && stage.status)))
        }))
        : h('p', { key: 'flow-empty', className: 'glf-hint' }, t('overview.noFlow'))
      const startHint = startVisible && !canStartFlow
        ? h('p', { key: 'start-hint', className: 'glf-hint' }, t('overview.startHint'))
        : null

      const workflowCard = h(Card, {
        key: 'workflow',
        title: t('overview.flowTitle'),
        subtitle: typeof workflow.message === 'string' && workflow.message ? workflow.message : null,
        actions: [makeStart(), makeContinue(), makeRestart(), makeAbort(), smokeControl, refreshControl].filter(Boolean),
      }, flowStrip, startHint)

      const awaitingBanner = showAwaiting
        ? h('div', { key: 'awaiting', className: 'glf-banner glf-banner-warn', role: 'status' },
          h('div', { className: 'glf-banner-main' },
            h('strong', { className: 'glf-banner-title' }, t('overview.awaitingTitle')),
            awaiting && awaiting.reason
              ? h('p', { className: 'glf-banner-text' }, t('overview.awaitingReason', { reason: awaiting.reason }))
              : null,
            awaiting && awaiting.stage
              ? h('p', { className: 'glf-banner-text' }, t('overview.awaitingStage', { stage: stageDisplayName(stages, awaiting.stage) }))
              : null,
            h('p', { className: 'glf-hint' }, t('overview.awaitingHint'))),
          makeContinue())
        : null

      const diagnostics = snapshot && Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : []
      const diagnosticsSignature = diagnostics.map(function (item) {
        return (item && item.at ? String(item.at) : '') + '|' + (item && item.level ? item.level : '') + '|' + (item && item.message ? item.message : '')
      }).join('\n')
      const showDiagnostics = diagnostics.length > 0 && diagnosticsSignature !== dismissedDiagnostics
      const diagnosticsBanner = showDiagnostics
        ? h('div', { key: 'diagnostics', className: 'glf-banner glf-banner-error', role: 'status' },
          h('div', { className: 'glf-banner-main' },
            h('strong', { className: 'glf-banner-title' }, t('diagnostics.title')),
            h('p', { className: 'glf-hint' }, t('diagnostics.hint')),
            h('ul', { className: 'glf-diag-list' }, diagnostics.slice(-6).map(function (item, index) {
              return h('li', { key: 'diag-' + index, className: 'glf-banner-text' },
                (item && item.level === 'error' ? '✕ ' : '! ') + (item && item.message ? item.message : ''))
            })),
            h('button', {
              type: 'button',
              className: 'glf-link-btn',
              onClick: function () { setDismissedDiagnostics(diagnosticsSignature) },
            }, t('diagnostics.dismiss'))))
        : null

      const pipelineCard = h(PipelineCard, {
        key: 'pipeline',
        t: t,
        snapshot: snapshot,
        busy: busy,
        confirm: confirm,
        runAction: runAction,
        canManageJobs: canManageJobs,
        onSelectJob: function (jobId) { setSelectedJobId(jobId) },
      })
      const logDrawer = selectedJob
        ? h(JobLogDrawer, { key: 'log', t: t, job: selectedJob, onClose: function () { setSelectedJobId(null) } })
        : null
      const mrCard = mr
        ? h(MergeRequestCard, { key: 'mr', t: t, snapshot: snapshot, busy: busy, confirm: confirm, runAction: runAction })
        : null
      const smokeCard = h(SmokeSummaryCard, {
        key: 'smoke',
        t: t,
        snapshot: snapshot,
        onViewFull: function () { goToTab('smoke') },
      })

      const sections = [workflowCard, awaitingBanner, diagnosticsBanner, pipelineCard, logDrawer, mrCard, smokeCard].filter(Boolean)
      return h('div', { className: 'glf-body' }, sections)
    }

    // ---------------------------------------------------------------------------
    // Local smoke tab.
    // ---------------------------------------------------------------------------
    function SmokeTab(props) {
      const { t, snapshot, busy, runAction } = props
      const smoke = snapshot && snapshot.smoke ? snapshot.smoke : {}
      const config = snapshot && snapshot.config ? snapshot.config : {}
      const smokeRunning = smoke.status === 'running'
      const busyNow = busy !== null
      const workflowRunning = !!(snapshot && snapshot.workflow && snapshot.workflow.state === 'running')
      const [log, setLog] = useState({ text: '', truncated: false, running: false, loading: true, error: null })
      const aliveRef = useRef(true)
      const boxRef = useRef(null)
      const stickRef = useRef(true)

      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
        }
      }, [])

      // Read the in-memory smoke log once, then every 2 s while it is running.
      useEffect(function () {
        let cancelled = false
        let timer = null
        let controller = null
        const tick = async function () {
          controller = newController()
          try {
            const value = await loadSmokeLog(controller ? controller.signal : undefined)
            if (cancelled) return
            const payload = value || {}
            const prepared = prepareLogText(payload.text, payload.truncated)
            setLog({ text: prepared.text, truncated: prepared.truncated, running: !!payload.running, loading: false, error: null })
            if (!payload.running) return
          } catch (cause) {
            if (cancelled) return
            if (isAbortError(cause)) return
            setLog(function (previous) {
              return { text: previous.text, truncated: previous.truncated, running: previous.running, loading: false, error: cause }
            })
            return
          }
          if (cancelled) return
          timer = setTimeout(function () {
            timer = null
            void tick()
          }, SMOKE_LOG_INTERVAL_MS)
        }
        void tick()
        return function () {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
          if (controller) controller.abort()
        }
      }, [smokeRunning])

      useEffect(function () {
        const node = boxRef.current
        if (!node) return
        if (stickRef.current) node.scrollTop = node.scrollHeight
      }, [log.text])

      function onScroll(event) {
        const node = event.currentTarget
        stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
      }

      const running = smokeRunning || log.running
      const status = running ? 'running' : (smoke.status || 'idle')
      const statusText = status === 'idle' ? t('smoke.notRun') : statusLabel(t, status)
      const text = log.text || cleanLogText(typeof smoke.output === 'string' ? smoke.output : '')
      const shown = text || (log.loading ? t('job.logLoading') : t('smoke.empty'))
      const duration = typeof smoke.durationMs === 'number' ? formatDurationMs(t, smoke.durationMs) : t('common.none')
      const exitText = typeof smoke.exitCode === 'number' ? String(smoke.exitCode) : t('common.none')
      const timeoutText = typeof config.smokeTimeoutMs === 'number' ? formatDurationMs(t, config.smokeTimeoutMs) : t('common.none')
      const truncated = log.truncated || smoke.truncated === true

      return h('div', { className: 'glf-body' },
        h(Card, {
          title: t('smoke.logTitle'),
          actions: h('button', {
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-btn-primary',
            disabled: busyNow || running,
            onClick: function () { runAction('run-smoke-tab', 'run_smoke', {}) },
          }, running ? t('smoke.running') : t('smoke.run')),
        },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } },
            h(StatusChip, { t: t, status: status, label: statusText }),
            h('span', { className: 'glf-meta' }, t('smoke.command')),
            h('code', { className: 'glf-code' }, smoke.command || config.smokeCommand || t('common.none')),
            h('span', { className: 'glf-meta' }, t('smoke.timeout') + ' ' + timeoutText),
            h('span', { className: 'glf-meta' }, t('smoke.duration') + ' ' + duration),
            h('span', { className: 'glf-meta' }, t('smoke.exit') + ' ' + exitText),
            typeof smoke.finishedAt === 'number'
              ? h('span', { className: 'glf-meta' }, t('smoke.lastRun') + ' ' + formatDate(t, smoke.finishedAt))
              : null),
          h('p', { className: 'glf-hint' }, t('smoke.config')),
          smoke.error ? h('p', { className: 'glf-field-error' }, t('smoke.errorLabel') + ' ' + String(smoke.error)) : null,
          h('div', { className: 'glf-logbox', ref: boxRef, onScroll: onScroll },
            h('pre', { className: 'glf-log', tabIndex: 0, 'aria-label': t('smoke.logTitle') }, shown)),
          truncated ? h('p', { className: 'glf-hint' }, t('smoke.truncated')) : null,
          !text && !log.loading ? h('p', { className: 'glf-hint' }, t('smoke.emptyHint')) : null,
          log.error
            ? h('p', { className: 'glf-field-error' }, t('error.withHint', {
              hint: t('job.logError'),
              message: log.error.message ? String(log.error.message) : t('error.unknown'),
            }))
            : null))
    }

    // ---------------------------------------------------------------------------
    // Build artifacts tab.
    // ---------------------------------------------------------------------------
    function filenameFromDisposition(value) {
      if (typeof value !== 'string' || !value) return ''
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value)
      if (encoded) {
        try { return decodeURIComponent(encoded[1]) } catch { /* fall through */ }
      }
      const quoted = /filename="([^"]+)"/i.exec(value)
      if (quoted) return quoted[1]
      const bare = /filename=([^;]+)/i.exec(value)
      return bare ? bare[1].trim() : ''
    }

    /** Streams one artifact through fetch so the card can show real progress. */
    /**
     * Open a streaming sink for a download: the File System Access picker when
     * available, otherwise the Origin Private File System so large artifacts
     * never have to sit in browser memory. Returns null when neither exists.
     */
    async function openArtifactSink(filename) {
      const suggested = String(filename || ('artifact' + '.bin'))
      if (typeof window !== 'undefined' && window.isSecureContext && typeof window.showSaveFilePicker === 'function') {
        let handle = null
        try {
          handle = await window.showSaveFilePicker({ suggestedName: suggested })
        } catch (cause) {
          if (cause && cause.name === 'AbortError') return { canceled: true }
          handle = null
        }
        if (handle) {
          const writable = await handle.createWritable()
          return {
            writable: writable,
            finish: async function () { await writable.close() },
            abort: async function () { try { await writable.abort() } catch { /* already closed */ } },
          }
        }
      }
      try {
        if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') return null
        const root = await navigator.storage.getDirectory()
        const safe = suggested.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(-160) || ('artifact' + '.bin')
        const entryName = 'glf-' + Date.now() + '-' + safe
        const handle = await root.getFileHandle(entryName, { create: true })
        const writable = await handle.createWritable()
        return {
          writable: writable,
          finish: async function () {
            await writable.close()
            const file = await handle.getFile()
            const href = URL.createObjectURL(file)
            const anchor = document.createElement('a')
            anchor.href = href
            anchor.download = suggested
            anchor.rel = 'noopener'
            anchor.click()
            setTimeout(function () {
              URL.revokeObjectURL(href)
              root.removeEntry(entryName).catch(function () {})
            }, 60000)
          },
          abort: async function () {
            try { await writable.abort() } catch { /* already closed */ }
            try { await root.removeEntry(entryName) } catch { /* already removed */ }
          },
        }
      } catch {
        return null
      }
    }

    /** Streams one artifact through fetch so the card can show real progress. */
    function ArtifactDownloadButton(props) {
      const { t, jobId, artifactPath, fallbackName, totalHint, label, ariaLabel } = props
      const [state, setState] = useState(null)
      const abortRef = useRef(null)
      const sinkRef = useRef(null)
      const mountedRef = useRef(true)

      useEffect(function () {
        mountedRef.current = true
        return function () {
          mountedRef.current = false
          if (abortRef.current) abortRef.current.abort()
          if (sinkRef.current) {
            try { void sinkRef.current.abort() } catch { /* already closed */ }
          }
        }
      }, [])

      function update(next) {
        if (mountedRef.current) setState(next)
      }

      function startDefaultDownload() {
        const anchor = document.createElement('a')
        anchor.href = artifactHref(jobId, artifactPath)
        anchor.download = fallbackName
        anchor.rel = 'noopener'
        anchor.click()
      }

      async function start() {
        if (state && (state.status === 'preparing' || state.status === 'downloading')) return
        update({ status: 'preparing', loaded: 0, total: totalHint || 0 })
        let sink = null
        try {
          sink = await openArtifactSink(fallbackName)
          if (sink && sink.canceled) { update(null); return }
          if (!sink) {
            startDefaultDownload()
            update({ status: 'fallback', loaded: 0, total: totalHint || 0 })
            return
          }
          sinkRef.current = sink
          const controller = new AbortController()
          abortRef.current = controller
          const response = await fetch(artifactHref(jobId, artifactPath), {
            signal: controller.signal,
            cache: 'no-store',
          })
          if (!response.ok) {
            let message = 'HTTP ' + response.status
            try {
              const body = await response.json()
              if (body && body.error && body.error.message) message = body.error.message
            } catch { /* binary or empty error body */ }
            throw new Error(message)
          }
          const filename = filenameFromDisposition(response.headers.get('content-disposition')) || fallbackName
          const headerTotal = Number(response.headers.get('content-length')) || 0
          const total = headerTotal || totalHint || 0
          if (!response.body || typeof response.body.getReader !== 'function') {
            await sink.abort()
            sinkRef.current = null
            startDefaultDownload()
            update({ status: 'fallback', loaded: 0, total: total })
            return
          }
          const reader = response.body.getReader()
          let loaded = 0
          let lastPaint = 0
          update({ status: 'downloading', loaded: 0, total: total })
          for (;;) {
            const step = await reader.read()
            if (step.done) break
            const chunk = step.value
            if (!chunk) continue
            loaded += chunk.byteLength
            await sink.writable.write(chunk)
            const now = Date.now()
            if (now - lastPaint > 100) {
              lastPaint = now
              update({ status: 'downloading', loaded: loaded, total: total })
            }
          }
          await sink.finish()
          sinkRef.current = null
          abortRef.current = null
          update({ status: 'done', loaded: loaded, total: total, filename: filename })
        } catch (cause) {
          if (sink) {
            try { await sink.abort() } catch { /* already closed */ }
            sinkRef.current = null
          }
          abortRef.current = null
          if (cause && cause.name === 'AbortError') { update(null); return }
          update({ status: 'error', loaded: 0, total: totalHint || 0, error: cause && cause.message ? String(cause.message) : t('error.unknown') })
        }
      }

      function cancel() {
        if (abortRef.current) abortRef.current.abort()
        if (sinkRef.current) {
          try { void sinkRef.current.abort() } catch { /* already closed */ }
          sinkRef.current = null
        }
        update(null)
      }

      const downloading = !!(state && (state.status === 'preparing' || state.status === 'downloading'))
      const total = state && state.total ? state.total : 0
      const percent = total > 0 && state.loaded > 0 ? Math.min(100, Math.round((state.loaded / total) * 100)) : null
      const determinate = !!(state && (state.status === 'downloading' || state.status === 'done') && percent !== null)
      let text = ''
      if (state) {
        if (state.status === 'error') text = t('artifacts.downloadFailed', { message: state.error })
        else if (state.status === 'fallback') text = t('artifacts.downloadFallback')
        else if (state.status === 'preparing') text = t('artifacts.preparingDownload')
        else if (state.status === 'done') text = t('artifacts.downloadDone', { loaded: formatBytes(t, state.loaded) })
        else if (percent === null) text = t('artifacts.downloadUnknown', { loaded: formatBytes(t, state.loaded) })
        else text = t('artifacts.downloadProgress', {
          percent: String(percent),
          loaded: formatBytes(t, state.loaded),
          total: formatBytes(t, total),
        })
      }
      return h('div', { className: 'glf-download-control' },
        h('button', {
          type: 'button',
          className: 'glf-btn glf-btn-sm',
          disabled: downloading,
          'aria-label': ariaLabel,
          onClick: function () { void start() },
        }, downloading ? t('artifacts.downloading') : label),
        state
          ? h('div', { className: 'glf-progress-track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': total > 0 ? 100 : undefined, 'aria-valuenow': percent === null ? undefined : percent, 'aria-label': t('artifacts.downloading') },
            h('div', {
              className: 'glf-progress-fill' + (determinate ? '' : ' glf-progress-indeterminate'),
              style: determinate ? { width: String(state.status === 'done' ? 100 : percent) + '%' } : undefined,
            }))
          : null,
        state
          ? h('div', { className: 'glf-progress-text' + (state.status === 'error' ? ' is-error' : '') },
            h('span', null, text),
            downloading ? h('button', { type: 'button', className: 'glf-link-btn', onClick: cancel }, t('artifacts.cancelDownload')) : null)
          : null)
    }

    function ArtifactsTab(props) {
      const { t, snapshot } = props
      const artifacts = Array.isArray(snapshot && snapshot.artifacts) ? snapshot.artifacts : []
      const jobsById = useMemo(function () {
        return collectJobs(snapshot && snapshot.pipeline ? snapshot.pipeline.stages : [])
      }, [snapshot])
      const groups = useMemo(function () {
        const list = []
        const map = {}
        for (let index = 0; index < artifacts.length; index += 1) {
          const item = artifacts[index]
          if (!item) continue
          const key = String(item.jobId)
          let group = map[key]
          if (!group) {
            group = {
              jobId: item.jobId,
              jobName: item.jobName || '',
              stage: item.stage || '',
              status: item.status || '',
              items: [],
            }
            map[key] = group
            list.push(group)
          }
          group.items.push(item)
        }
        return list
      }, [artifacts])

      if (groups.length === 0) {
        return h('div', { className: 'glf-body' },
          h(Card, { title: t('artifacts.title') },
            h(EmptyState, { title: t('artifacts.emptyTitle'), hint: t('artifacts.emptyHint') })))
      }

      return h('div', { className: 'glf-body' }, groups.map(function (group) {
        const job = jobsById[String(group.jobId)] || null
        const zipAvailable = !!(job && job.artifactsFile)
        return h(Card, {
          key: group.jobId,
          title: group.jobName || t('common.unknown'),
          subtitle: group.stage ? t('artifacts.stage') + ' ' + group.stage : null,
          actions: [
            group.status ? h(StatusChip, { key: 'status', t: t, status: group.status }) : null,
            zipAvailable
              ? h(ArtifactDownloadButton, {
                key: 'zip',
                t: t,
                jobId: group.jobId,
                artifactPath: '',
                fallbackName: (job.artifactsFile && job.artifactsFile.filename) || ('job-' + group.jobId + '-artifacts.zip'),
                totalHint: (job.artifactsFile && job.artifactsFile.size) || 0,
                label: t('artifacts.downloadAll'),
              })
              : null,
          ].filter(Boolean),
        }, h('ul', { className: 'glf-art-list' }, group.items.map(function (item, itemIndex) {
          const filename = item.filename || t('common.unknown')
          const sizeText = formatBytes(t, item.size)
          const expireText = item.expireAt ? formatDate(t, item.expireAt) : t('artifacts.neverExpire')
          return h('li', { key: (item.filename || 'artifact') + '-' + itemIndex, className: 'glf-art-row' },
            h('div', { className: 'glf-art-main' },
              h('span', { className: 'glf-art-name glf-mono' }, filename),
              h('span', { className: 'glf-hint' }, t('artifacts.rowMeta', { size: sizeText, expire: expireText }))),
            h('div', { className: 'glf-art-actions' },
              item.path === ''
                ? h(ArtifactDownloadButton, {
                  t: t,
                  jobId: group.jobId,
                  artifactPath: '',
                  fallbackName: item.filename || ('job-' + group.jobId + '-artifacts.zip'),
                  totalHint: item.size || 0,
                  label: t('artifacts.download'),
                  ariaLabel: t('artifacts.downloadLabel', { filename: filename }),
                })
                : h('a', {
                  className: 'glf-btn glf-btn-sm',
                  href: item.webUrl || '#',
                  target: '_blank',
                  rel: 'noreferrer noopener',
                }, t('artifacts.openInGitLab'))))
        })))
      }))
    }

    // ---------------------------------------------------------------------------
    // Merge request tab.
    // ---------------------------------------------------------------------------
    function MergeRequestTab(props) {
      const { t, snapshot, busy, confirm, runAction } = props
      const mr = snapshot && snapshot.mr ? snapshot.mr : null
      if (!mr) {
        return h('div', { className: 'glf-body' },
          h(Card, { title: t('mr.title') },
            h(EmptyState, { title: t('mr.noneTitle'), hint: t('mr.noneHint') })))
      }
      return h('div', { className: 'glf-body' },
        h(MergeRequestCard, { t: t, snapshot: snapshot, busy: busy, confirm: confirm, runAction: runAction }))
    }

    // ---------------------------------------------------------------------------
    // Settings tab: connection and flow configuration.
    // ---------------------------------------------------------------------------
    function msToSecondsText(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return ''
      return String(Math.round((ms / 1000) * 100) / 100)
    }

    function msToMinutesText(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return ''
      return String(Math.round((ms / 60000) * 100) / 100)
    }

    function configToFlowForm(config) {
      const source = config || {}
      return {
        repoPath: typeof source.repoPath === 'string' ? source.repoPath : '',
        targetBranch: typeof source.targetBranch === 'string' ? source.targetBranch : '',
        sourceBranch: typeof source.sourceBranch === 'string' ? source.sourceBranch : '',
        branchPrefix: typeof source.branchPrefix === 'string' ? source.branchPrefix : '',
        smokeCommand: typeof source.smokeCommand === 'string' ? source.smokeCommand : '',
        smokeTimeout: msToSecondsText(source.smokeTimeoutMs),
        functionalStages: Array.isArray(source.functionalStages) ? source.functionalStages.join(', ') : '',
        fullStages: Array.isArray(source.fullStages) ? source.fullStages.join(', ') : '',
        buildStage: typeof source.buildStage === 'string' ? source.buildStage : '',
        buildJobName: typeof source.buildJobName === 'string' ? source.buildJobName : '',
        autoMerge: source.autoMerge !== false,
        autoPlayBuild: source.autoPlayBuild !== false,
        pollInterval: msToSecondsText(source.pollIntervalMs),
        ciTimeout: msToMinutesText(source.ciTimeoutMs),
        commitMessage: typeof source.commitMessage === 'string' ? source.commitMessage : '',
      }
    }

    function SettingsTab(props) {
      const { t, snapshot, busy, confirm, runAction } = props
      const connection = snapshot && snapshot.connection ? snapshot.connection : null
      const config = snapshot && snapshot.config ? snapshot.config : {}
      const busyNow = busy !== null
      const workflowRunning = !!(snapshot && snapshot.workflow && snapshot.workflow.state === 'running')
      const [form, setForm] = useState(function () {
        return {
          repoUrl: connection ? connection.webUrl || '' : '',
          username: connection ? connection.username || '' : '',
          password: '',
          token: '',
          insecureTls: config.insecureTls === true,
          serviceUrl: connection ? connection.baseUrl || '' : '',
          projectPath: connection ? connection.projectPath || '' : '',
        }
      })
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [errors, setErrors] = useState({})
      const [flow, setFlow] = useState(function () { return configToFlowForm(config) })
      const [flowErrors, setFlowErrors] = useState({})
      const secretsRequestedRef = useRef(false)

      useEffect(function () {
        if (!connection || secretsRequestedRef.current) return undefined
        secretsRequestedRef.current = true
        let alive = true
        postAction('reveal_credentials', {}).then(function (value) {
          if (!alive || !value || !value.credentials) return
          const password = typeof value.credentials.password === 'string' ? value.credentials.password : ''
          const token = typeof value.credentials.token === 'string' ? value.credentials.token : ''
          if (!password && !token) return
          setForm(function (previous) {
            if (previous.password || previous.token) return previous
            return Object.assign({}, previous, { password: password, token: token })
          })
        }).catch(function () {})
        return function () { alive = false }
      }, [connection ? String(connection.baseUrl || '') + '|' + String(connection.username || '') : ''])

      function updateConnection(name, value) {
        setForm(function (previous) {
          const next = Object.assign({}, previous)
          next[name] = value
          return next
        })
        setErrors(function (previous) {
          if (!previous[name]) return previous
          const next = Object.assign({}, previous)
          delete next[name]
          return next
        })
      }

      function updateFlow(name, value) {
        setFlow(function (previous) {
          const next = Object.assign({}, previous)
          next[name] = value
          return next
        })
        setFlowErrors(function (previous) {
          if (!previous[name]) return previous
          const next = Object.assign({}, previous)
          delete next[name]
          return next
        })
      }

      function validateConnection() {
        const next = {}
        if (!form.repoUrl.trim()) next.repoUrl = t('error.repoUrlRequired')
        if (!form.username.trim()) next.username = t('error.usernameRequired')
        if (!connection && !form.password && !form.token) next.password = t('error.credentialRequired')
        setErrors(next)
        return Object.keys(next).length === 0
      }

      function connectionPayload() {
        const repoUrl = form.repoUrl.trim()
        const payload = { repoUrl: repoUrl, username: form.username.trim(), insecureTls: !!form.insecureTls }
        // A stored base URL also resolves GitLab installations under a
        // relative URL root, where the clone URL alone is ambiguous. Explicit
        // advanced values win over the stored connection.
        if (form.serviceUrl.trim()) payload.serviceUrl = form.serviceUrl.trim()
        else if (connection && connection.baseUrl && repoUrl.indexOf(connection.baseUrl) === 0) payload.serviceUrl = connection.baseUrl
        if (form.projectPath.trim()) payload.projectPath = form.projectPath.trim()
        if (form.password) payload.password = form.password
        if (form.token) payload.token = form.token
        return payload
      }

      async function runConnectionAction(key, action) {
        if (!validateConnection()) return
        await runAction(key, action, connectionPayload())
        // Keep the entered secrets in the form so the eye toggle can reveal them again.
      }

      function saveFlow() {
        const next = {}
        const smokeTimeout = positiveNumber(flow.smokeTimeout)
        if (smokeTimeout === null) next.smokeTimeout = t('validation.numberInvalid', { field: t('settings.smokeTimeout') })
        const pollInterval = positiveNumber(flow.pollInterval)
        if (pollInterval === null) next.pollInterval = t('validation.numberInvalid', { field: t('settings.pollInterval') })
        const ciTimeout = positiveNumber(flow.ciTimeout)
        if (ciTimeout === null) next.ciTimeout = t('validation.numberInvalid', { field: t('settings.ciTimeout') })
        setFlowErrors(next)
        if (Object.keys(next).length > 0) return
        runAction('save-settings', 'save_settings', {
          repoPath: flow.repoPath.trim(),
          targetBranch: flow.targetBranch.trim(),
          sourceBranch: flow.sourceBranch.trim(),
          branchPrefix: flow.branchPrefix.trim(),
          smokeCommand: flow.smokeCommand.trim(),
          smokeTimeoutMs: Math.round(smokeTimeout * 1000),
          functionalStages: splitList(flow.functionalStages),
          fullStages: splitList(flow.fullStages),
          buildStage: flow.buildStage.trim() || 'build',
          buildJobName: flow.buildJobName.trim(),
          autoMerge: !!flow.autoMerge,
          autoPlayBuild: !!flow.autoPlayBuild,
          insecureTls: !!form.insecureTls,
          pollIntervalMs: Math.round(pollInterval * 1000),
          ciTimeoutMs: Math.round(ciTimeout * 60000),
          commitMessage: flow.commitMessage.trim(),
        })
      }

      async function pickWorkspace() {
        const value = await runAction('pick-workspace', 'pick_workspace', {})
        if (!value || !value.workspace) return
        updateFlow('repoPath', value.workspace.path || '')
        if (value.workspace.repoUrl) updateConnection('repoUrl', value.workspace.repoUrl)
      }

      async function inspectWorkspace() {
        const path = flow.repoPath.trim()
        if (!path) return
        const value = await runAction('inspect-workspace', 'inspect_workspace', { path: path })
        if (!value || !value.workspace) return
        updateFlow('repoPath', value.workspace.path || path)
        if (value.workspace.repoUrl) updateConnection('repoUrl', value.workspace.repoUrl)
      }

      async function switchWorkspaceBranch(branch) {
        const value = await runAction('switch-branch', 'switch_branch', { branch: branch })
        if (!value) return
        // The Host clears sourceBranch on a manual switch; mirror that here.
        updateFlow('sourceBranch', '')
        if (value.workspace && value.workspace.path) updateFlow('repoPath', value.workspace.path)
      }

      const logoutArmed = confirm.pending === 'logout'
      const logoutControl = logoutArmed
        ? h(InlineConfirm, {
          t: t,
          question: t('settings.logoutConfirm'),
          danger: true,
          busy: busyNow,
          onCancel: confirm.cancel,
          onConfirm: function () {
            confirm.cancel()
            runAction('logout', 'logout', {})
          },
        })
        : h('button', {
          type: 'button',
          className: 'glf-btn glf-btn-sm glf-btn-danger',
          disabled: busyNow || workflowRunning,
          onClick: function () { confirm.arm('logout') },
        }, t('settings.logout'))

      const connectionCard = h(Card, { title: t('settings.connectionTitle') },
        connection
          ? h('p', { className: 'glf-hint-text' }, t('settings.identity', {
            project: connection.projectPath || connection.projectName || t('common.none'),
            user: connection.username || t('common.unknown'),
          }))
          : h('p', { className: 'glf-hint' }, t('header.notConnected')),
        h('div', { className: 'glf-form-grid' },
          h(TextField, {
            id: 'glf-conn-repo-url',
            label: t('settings.repoUrl'),
            value: form.repoUrl,
            onChange: function (value) { updateConnection('repoUrl', value) },
            placeholder: t('login.repoUrlPlaceholder'),
            error: errors.repoUrl,
            type: 'url',
            autoComplete: 'url',
          }),
          h(TextField, {
            id: 'glf-conn-username',
            label: t('settings.username'),
            value: form.username,
            onChange: function (value) { updateConnection('username', value) },
            error: errors.username,
            autoComplete: 'username',
          }),
          h(SecretField, {
            t: t,
            id: 'glf-conn-password',
            label: t('settings.password'),
            value: form.password,
            onChange: function (value) { updateConnection('password', value) },
            placeholder: connection && !form.password ? t('settings.passwordKeep') : '',
            error: errors.password,
            autoComplete: 'current-password',
          }),
          h(SecretField, {
            t: t,
            id: 'glf-conn-token',
            label: t('settings.token'),
            value: form.token,
            onChange: function (value) { updateConnection('token', value) },
            placeholder: connection && !form.token ? t('settings.passwordKeep') : '',
            autoComplete: 'off',
          }),
          h(SwitchField, {
            id: 'glf-conn-insecure',
            label: t('settings.insecureTls'),
            checked: form.insecureTls,
            onChange: function (value) { updateConnection('insecureTls', value) },
            hint: t('login.insecureTlsHint'),
          })),
        h('button', {
          type: 'button',
          className: 'glf-link-btn',
          'aria-expanded': showAdvanced ? 'true' : 'false',
          'aria-controls': showAdvanced ? 'glf-conn-advanced' : undefined,
          onClick: function () { setShowAdvanced(function (value) { return !value }) },
        }, showAdvanced ? t('login.advancedHide') : t('login.advanced')),
        showAdvanced
          ? h('div', { id: 'glf-conn-advanced', className: 'glf-advanced' },
            h('p', { className: 'glf-hint' }, t('login.advancedHint')),
            h(TextField, {
              id: 'glf-conn-service-url',
              label: t('login.serviceUrl'),
              value: form.serviceUrl,
              onChange: function (value) { updateConnection('serviceUrl', value) },
              placeholder: t('login.serviceUrlPlaceholder'),
              autoComplete: 'url',
            }),
            h(TextField, {
              id: 'glf-conn-project-path',
              label: t('login.projectPath'),
              value: form.projectPath,
              onChange: function (value) { updateConnection('projectPath', value) },
              placeholder: t('login.projectPathPlaceholder'),
            }))
          : null,
        h('p', { className: 'glf-hint' }, t('settings.connectionHint')),
        h('p', { className: 'glf-hint' }, t('settings.tokenHint')),
        h('div', { className: 'glf-form-actions' },
          h('button', {
            type: 'button',
            className: 'glf-btn glf-btn-sm',
            disabled: busyNow || workflowRunning,
            onClick: function () { void runConnectionAction('test-connection', 'test_connection') },
          }, t('settings.testConnection')),
          h('button', {
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-btn-primary',
            disabled: busyNow || workflowRunning,
            onClick: function () { void runConnectionAction('save-connection', 'login') },
          }, t('settings.saveConnection')),
          logoutControl))

      const flowCard = h(Card, { title: t('settings.flowTitle') },
        h('p', { className: 'glf-hint' }, t('settings.flowHint')),
        h('p', { className: 'glf-hint' },
          h('span', null, t('settings.workingDir') + ' '),
          h('code', { className: 'glf-mono' }, config.repoPath || t('common.none'))),
        h('div', { className: 'glf-form-grid' },
          h(WorkspaceField, {
            t: t,
            id: 'glf-flow-repo-path',
            label: t('settings.repoPath'),
            value: flow.repoPath,
            onChange: function (value) { updateFlow('repoPath', value) },
            hint: t('settings.repoPathHint'),
            workspace: snapshot.workspace,
            busy: busyNow || workflowRunning,
            onPick: function () { void pickWorkspace() },
            onInspect: function () { void inspectWorkspace() },
            onSwitchBranch: function (branch) { void switchWorkspaceBranch(branch) },
          }),
          h(TextField, {
            id: 'glf-flow-target-branch',
            label: t('settings.targetBranch'),
            value: flow.targetBranch,
            onChange: function (value) { updateFlow('targetBranch', value) },
          }),
          h(TextField, {
            id: 'glf-flow-source-branch',
            label: t('settings.sourceBranch'),
            value: flow.sourceBranch,
            onChange: function (value) { updateFlow('sourceBranch', value) },
            placeholder: t('settings.sourceBranchPlaceholder'),
          }),
          h(TextField, {
            id: 'glf-flow-branch-prefix',
            label: t('settings.branchPrefix'),
            value: flow.branchPrefix,
            onChange: function (value) { updateFlow('branchPrefix', value) },
          }),
          h(TextField, {
            id: 'glf-flow-smoke-command',
            label: t('settings.smokeCommand'),
            value: flow.smokeCommand,
            onChange: function (value) { updateFlow('smokeCommand', value) },
            mono: true,
          }),
          h(TextField, {
            id: 'glf-flow-smoke-timeout',
            label: t('settings.smokeTimeout'),
            value: flow.smokeTimeout,
            onChange: function (value) { updateFlow('smokeTimeout', value) },
            error: flowErrors.smokeTimeout,
            type: 'number',
            inputMode: 'numeric',
            min: '5',
            step: '1',
          }),
          h(TextField, {
            id: 'glf-flow-functional-stages',
            label: t('settings.functionalStages'),
            value: flow.functionalStages,
            onChange: function (value) { updateFlow('functionalStages', value) },
          }),
          h(TextField, {
            id: 'glf-flow-full-stages',
            label: t('settings.fullStages'),
            value: flow.fullStages,
            onChange: function (value) { updateFlow('fullStages', value) },
          }),
          h(TextField, {
            id: 'glf-flow-build-stage',
            label: t('settings.buildStage'),
            value: flow.buildStage,
            onChange: function (value) { updateFlow('buildStage', value) },
          }),
          h(TextField, {
            id: 'glf-flow-build-job-name',
            label: t('settings.buildJobName'),
            value: flow.buildJobName,
            onChange: function (value) { updateFlow('buildJobName', value) },
            placeholder: t('settings.buildJobNamePlaceholder'),
          }),
          h(TextField, {
            id: 'glf-flow-poll-interval',
            label: t('settings.pollInterval'),
            value: flow.pollInterval,
            onChange: function (value) { updateFlow('pollInterval', value) },
            error: flowErrors.pollInterval,
            type: 'number',
            inputMode: 'numeric',
            min: '1',
            step: '1',
          }),
          h(TextField, {
            id: 'glf-flow-ci-timeout',
            label: t('settings.ciTimeout'),
            value: flow.ciTimeout,
            onChange: function (value) { updateFlow('ciTimeout', value) },
            error: flowErrors.ciTimeout,
            type: 'number',
            inputMode: 'numeric',
            min: '0.5',
            step: '1',
          }),
          h(TextField, {
            id: 'glf-flow-commit-message',
            label: t('settings.commitMessage'),
            value: flow.commitMessage,
            onChange: function (value) { updateFlow('commitMessage', value) },
            placeholder: t('settings.commitMessagePlaceholder'),
          }),
          h(SwitchField, {
            id: 'glf-flow-auto-merge',
            label: t('settings.autoMerge'),
            checked: flow.autoMerge,
            onChange: function (value) { updateFlow('autoMerge', value) },
          }),
          h(SwitchField, {
            id: 'glf-flow-auto-play',
            label: t('settings.autoPlayBuild'),
            checked: flow.autoPlayBuild,
            onChange: function (value) { updateFlow('autoPlayBuild', value) },
          })),
        h('div', { className: 'glf-form-actions' },
          h('button', {
            type: 'button',
            className: 'glf-btn glf-btn-sm glf-btn-primary',
            disabled: busyNow,
            onClick: saveFlow,
          }, t('settings.save'))))

      return h('div', { className: 'glf-body' }, connectionCard, flowCard)
    }

    // ---------------------------------------------------------------------------
    // Page chrome.
    // ---------------------------------------------------------------------------
    function PanelHeader(props) {
      const { t, snapshot, refreshing, onRefresh, onOpenSettings, canOpenSettings } = props
      const workflow = snapshot && snapshot.workflow ? snapshot.workflow : null
      const state = workflow && workflow.state ? workflow.state : 'idle'
      const connection = snapshot && snapshot.connection ? snapshot.connection : null
      return h('header', { className: 'glf-header' },
        h('div', { className: 'glf-header-main' },
          h('span', { className: 'glf-brand' }, h(GitLabIcon, { size: 28 })),
          h('div', { className: 'glf-heading' },
            h('h1', { className: 'glf-title' }, t('app.title')),
            h('p', { className: 'glf-subtitle' }, connectionText(t, connection)))),
        h('div', { className: 'glf-header-actions' },
          connection
            ? h(StatusChip, { t: t, status: state, label: workflowStatusLabel(t, state), tone: workflowStatusTone(state) })
            : h(StatusChip, { t: t, status: 'idle', label: t('header.notConnected'), tone: 'idle' }),
          h('button', {
            type: 'button',
            className: 'glf-icon-btn',
            'aria-label': t('header.refresh'),
            title: t('header.refresh'),
            disabled: !!refreshing || !connection,
            onClick: onRefresh,
          }, refreshing ? h(Spinner) : h(Icon, { name: 'refresh', size: 16 })),
          h('button', {
            type: 'button',
            className: 'glf-icon-btn',
            'aria-label': t('header.settings'),
            title: t('header.settings'),
            disabled: !canOpenSettings,
            onClick: onOpenSettings,
          }, h(Icon, { name: 'settings', size: 16 }))))
    }

    const TAB_LABEL_KEYS = {
      overview: 'tab.overview',
      smoke: 'tab.smoke',
      artifacts: 'tab.artifacts',
      mr: 'tab.mr',
      settings: 'tab.settings',
    }

    function TabBar(props) {
      const { t, active, onChange } = props
      function onKeyDown(event) {
        const index = TAB_IDS.indexOf(active)
        let nextIndex = -1
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % TAB_IDS.length
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TAB_IDS.length) % TAB_IDS.length
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = TAB_IDS.length - 1
        if (nextIndex >= 0) {
          event.preventDefault()
          onChange(TAB_IDS[nextIndex])
        }
      }
      return h('div', { className: 'glf-tabs', role: 'tablist', 'aria-label': t('tabs.label'), onKeyDown: onKeyDown },
        TAB_IDS.map(function (id) {
          return h('button', {
            key: id,
            type: 'button',
            role: 'tab',
            id: 'glf-tab-' + id,
            tabIndex: active === id ? 0 : -1,
            'aria-selected': active === id ? 'true' : 'false',
            'aria-controls': 'glf-tabpanel',
            className: 'glf-tab',
            onClick: function () { onChange(id) },
          }, t(TAB_LABEL_KEYS[id]))
        }))
    }

    // ---------------------------------------------------------------------------
    // The main-column page: header, tabs, one tab body, and the action toast.
    // ---------------------------------------------------------------------------
    function GitLabPanel(props) {
      const t = useT(props)
      const [tab, setTab] = useState('overview')
      const [toast, setToast] = useState(null)
      const [busy, setBusy] = useState(null)
      const toastTimerRef = useRef(null)
      const busyRef = useRef(null)
      const aliveRef = useRef(false)
      const confirm = useConfirm()
      const snapshotState = useSnapshot()
      const applySnapshot = snapshotState.applySnapshot
      const markUnauthorized = snapshotState.markUnauthorized
      const loadSnapshot = snapshotState.load

      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
          if (toastTimerRef.current !== null) {
            clearTimeout(toastTimerRef.current)
            toastTimerRef.current = null
          }
        }
      }, [])

      const notify = useCallback(function (tone, text) {
        setToast({ tone: tone, text: text })
        if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(function () {
          toastTimerRef.current = null
          if (aliveRef.current) setToast(null)
        }, TOAST_CLEAR_MS)
      }, [])

      const runAction = useCallback(async function (key, action, payload) {
        if (busyRef.current !== null) return null
        busyRef.current = key
        setBusy(key)
        try {
          const value = await postAction(action, payload || {})
          if (!aliveRef.current) return value
          if (value && value.snapshot) applySnapshot(value.snapshot)
          notify('success', (value && value.message) || t('toast.done'))
          return value
        } catch (cause) {
          if (!aliveRef.current) return null
          if (cause && cause.code === 'unauthorized') markUnauthorized()
          notify('error', actionErrorText(t, cause))
          return null
        } finally {
          busyRef.current = null
          if (aliveRef.current) setBusy(null)
        }
      }, [applySnapshot, markUnauthorized, notify, t])

      const snapshot = snapshotState.snapshot
      const status = snapshotState.status
      const connected = !!(snapshot && snapshot.connection)
      const showTabs = !!snapshot && connected && status !== 'unauthorized'

      function refresh() {
        void loadSnapshot({ refresh: true })
      }

      function openSettings() {
        if (!connected) return
        setTab('settings')
      }

      function renderBody() {
        if (status === 'unauthorized') {
          return h('div', { className: 'glf-body' },
            h(StateCard, {
              title: t('auth.lostTitle'),
              hint: t('auth.lostBody'),
              action: h('button', {
                type: 'button',
                className: 'glf-btn',
                onClick: function () {
                  if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
                    window.location.reload()
                  }
                },
              }, t('auth.refreshPage')),
            }))
        }
        if (!snapshot) {
          if (status === 'error') {
            const readError = snapshotState.error
            return h('div', { className: 'glf-body' },
              h(StateCard, {
                title: t('app.errorTitle'),
                hint: readError && readError.message ? String(readError.message) : t('error.unknown'),
                action: h('button', {
                  type: 'button',
                  className: 'glf-btn',
                  onClick: function () { void loadSnapshot({}) },
                }, t('common.retry')),
              }))
          }
          return h('div', { className: 'glf-body' }, h(StateCard, { loading: true, title: t('app.loading') }))
        }
        if (!connected) {
          return h('div', { className: 'glf-body' },
            h(LoginGate, {
              t: t,
              snapshot: snapshot,
              applySnapshot: applySnapshot,
              markUnauthorized: markUnauthorized,
              notify: notify,
            }))
        }
        const stale = snapshotState.error
          ? h('div', { key: 'stale', className: 'glf-banner glf-banner-warn', role: 'status' },
            h('div', { className: 'glf-banner-main' },
              h('strong', { className: 'glf-banner-title' }, t('app.staleHint')),
              h('p', { className: 'glf-banner-text' }, snapshotState.error.message ? String(snapshotState.error.message) : t('error.unknown'))))
          : null
        let content = null
        if (tab === 'smoke') {
          content = h(SmokeTab, { t: t, snapshot: snapshot, busy: busy, runAction: runAction })
        } else if (tab === 'artifacts') {
          content = h(ArtifactsTab, { t: t, snapshot: snapshot })
        } else if (tab === 'mr') {
          content = h(MergeRequestTab, { t: t, snapshot: snapshot, busy: busy, confirm: confirm, runAction: runAction })
        } else if (tab !== 'settings') {
          content = h(OverviewTab, {
            t: t,
            snapshot: snapshot,
            busy: busy,
            confirm: confirm,
            runAction: runAction,
            notify: notify,
            goToTab: setTab,
          })
        }
        // Keep the Settings component mounted while other tabs are active so
        // unsaved connection/flow edits survive a tab switch.
        const settingsPane = h('div', {
          key: 'settings-pane',
          style: { display: tab === 'settings' ? 'contents' : 'none' },
        }, h(SettingsTab, { t: t, snapshot: snapshot, busy: busy, confirm: confirm, runAction: runAction }))
        return h('div', {
          className: 'glf-body',
          role: 'tabpanel',
          id: 'glf-tabpanel',
          'aria-labelledby': 'glf-tab-' + tab,
        }, stale, content, settingsPane)
      }

      const toastNode = toast
        ? h('div', {
          className: 'glf-toast',
          'data-tone': toast.tone,
          role: 'status',
          'aria-live': 'polite',
        }, toast.text)
        : null

      return h('div', { className: 'glf-page' },
        h(GlobalStyle),
        h('div', { className: 'glf-inner' },
          h(PanelHeader, {
            t: t,
            snapshot: snapshot,
            refreshing: snapshotState.refreshing,
            onRefresh: refresh,
            onOpenSettings: openSettings,
            canOpenSettings: connected,
          }),
          showTabs ? h(TabBar, { t: t, active: tab, onChange: setTab }) : null,
          renderBody(),
          toastNode))
    }


    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: ZH, en: EN })
        }, 'gitlab-flow: dictionaries')
        const t = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : localTranslate
        ctx.slots.inject('main', function () {
          return ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
          }, GitLabPanel)
        })
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 10,
            locale: NS,
            label: function () {
              return t('sidebar.label')
            },
          }, GitLabIcon)
        })
      },
    }
  },
})
