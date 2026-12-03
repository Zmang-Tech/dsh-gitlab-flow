# GitLab 流水线

在 DeepSeek Harness 左侧栏固定一个 GitLab 标志入口，打开一块管理完整交付流程的看板：本地沙箱烟测 → 提交/推送 → 合并请求 → CI 功能/全量测试 → 构建出包 → 构建成功后自动合并。

## 安装

### 方式一：从 npm 安装（推荐）

本插件已发布到 npm：[`dsh-gitlab-flow`](https://www.npmjs.com/package/dsh-gitlab-flow)。

1. 打开 **插件 → 添加插件**。
2. 在「包名或地址」直接输入：

   ```text
   dsh-gitlab-flow
   ```

3. 「安装源」选择默认的 npm 官方源，或选择“中国大陆镜像源”。插件已同步到 `registry.npmmirror.com`；如果镜像尚未同步到最新版本，可先用官方源或稍后重试。
4. 点击「安装」，等待下载、选择并激活；如提示是否启用，确认启用。刷新页面后左侧栏应出现 GitLab 图标。

Agent 会话中同样可以执行：

```text
plugin_manager install_bundle target = "dsh-gitlab-flow"
```

### 方式二：从 GitHub 地址安装

如果希望安装最新源码而不是 npm 发布版，可以在「包名或地址」输入 GitHub 仓库地址：

```text
https://github.com/Zmang-Tech/dsh-gitlab-flow
```

「安装源」只决定 npm 依赖从哪个源下载；本插件没有 npm 依赖，镜像源不能代替 GitHub 仓库本身的访问。GitHub 无法访问时，请改用 npm、Release ZIP 或本地克隆目录。

Agent 会话中对应的目标为：

```text
plugin_manager install_bundle target = "https://github.com/Zmang-Tech/dsh-gitlab-flow"
```

### 方式三：Release ZIP

从 [GitHub Releases](https://github.com/Zmang-Tech/dsh-gitlab-flow/releases) 下载
`dsh-gitlab-flow-<version>.zip`，解压后得到 `dsh-gitlab-flow-<version>/` 目录，再在 **插件 → 添加插件** 中选择该目录。

### 方式四：本地克隆

```bash
git clone https://github.com/Zmang-Tech/dsh-gitlab-flow.git
```

在 **插件 → 添加插件** 中选择克隆目录，或在 Agent 会话中执行 `plugin_manager install_bundle`，目标填克隆目录的绝对路径。安装后刷新 Web GUI。

## 首次使用

1. 点击左侧栏的 GitLab 图标。
2. 在「本地工作目录」点击 **选择目录**，选中通过 `git clone` 得到的仓库目录；插件会读取 `origin` 自动识别 GitLab 仓库地址，并提示你登录。
3. 也可以手动输入目录后点「识别仓库」。输入框右上角的分支下拉框可切换本地/远程分支（登录前即可使用）。
4. 填写用户名和密码；启用两步验证的账号请展开“使用访问令牌”并填写个人访问令牌（PAT）。
5. 如使用自签证书，打开“跳过 TLS 证书校验”；GitLab 挂在相对路径时，展开高级选项填写服务地址和项目路径。
6. 连接成功后进入「设置」页：填写本地烟测命令、目标分支、测试/构建阶段名等。
7. 回到「概览」点击 **开始全流程**。

密码登录通过 GitLab 网页会话（`_gitlab_session` cookie）完成，API 与 Git 推送均由 Host 端代为执行。密码和令牌保存在 Host 凭据服务中；设置页通过仅限已登录所有者的接口按需读取，默认以掩码显示，点击眼睛图标可查看明文。手动切换分支后，流程使用当前分支作为开发分支；如果当前分支就是目标分支，开始流程时会自动创建 `dsh/flow-<时间戳>` 分支。

## 看板能力

- **概览**：9 步流程状态、等待修复提示、合并请求摘要、按阶段分组的 Job 卡片、Job 实时日志。
- **Job 操作**：取消运行中的 Job、重试失败 Job、运行手动（manual）Job。
- **本地烟测**：随时单独运行，查看完整输出、退出码与耗时。
- **构建产物**：按 Job 下载 `artifacts.zip`，下载时显示实时进度条、已下载字节、百分比与取消按钮；大文件通过 File System Access API 直接边下边写入磁盘。报告类产物（JUnit/覆盖率等）提供“在 GitLab 查看”入口，因为 GitLab 的单个文件下载需要归档内路径。
- **合并请求**：查看状态、冲突与流水线，构建通过且无冲突后手动“立即合并”；默认在构建产物成功后自动合并。
- **流程恢复**：等待修复时既可以修复代码后继续，也可以“放弃并重新开始”；如果只是 CI 基础设施失败，可在 GitLab/看板重试失败 Job，流水线转绿后再点“继续修复并重试”（无需新提交）。
- **设置**：连接与流程参数均可随时修改，凭据存储在 DSH 凭据服务中。


## 安装排错

### 从本地目录切换到 npm 后插件页报 ENOENT

如果先以本地目录安装、卸载后又从 npm 安装，运行中的 DSH 进程可能仍缓存旧目录的模块解析路径，插件页会出现类似 ENOENT ... <旧目录>\locale 的错误，但 npm 包本身已经正确安装。

- 重启 DSH：下次启动会从 profile 的 npm 依赖重新解析。
- 或在 Windows 下把旧目录改为指向 C:\Users\<用户>\.dsh\profiles\desktop\node_modules\dsh-gitlab-flow 的 Junction，当前进程会立即恢复。

## 流程语义

- 只有推送分支并创建合并请求之后，看板才会读取该 MR 的 CI 流水线。
- 功能测试阶段与全量测试阶段必须全部通过；构建阶段必须成功且存在产物。
- 构建成功后默认自动合并；若合并被冲突/审批阻塞，流程停在“等待修复”。
- 烟测或 CI 失败时流程停在“等待修复”，修复代码后点击 **继续修复并重试**：插件会重新烟测、提交、推送并等待新的 CI。
- 手动 Job 默认自动运行，可在设置中关闭。

## 已知限制

- 密码登录不适用于强制两步验证的账号，请使用个人访问令牌。- 自托管 GitLab 若挂在相对路径（例如 `https://host/gitlab`），请在登录时同时填写 GitLab 服务地址和项目路径。
- CI 只展示与合并请求关联的流水线；没有合并请求时不会显示项目级流水线（符合“先 MR 后 CI”的约束）。
- 构建产物列表中，单个文件的下载依赖 GitLab 归档内的路径；嵌套目录中的文件若下载失败，请使用该 Job 的“下载全部产物（zip）”。
- 看板只展示当前合并请求的流水线历史；更多历史数据仍可在 GitLab 中查看。
- 本地烟测在 Host 机器上的仓库目录中执行，并非容器级隔离；请把它当作可信命令。
- 插件不负责修改代码：CI/烟测失败需要用户或 Agent 修复后继续。
