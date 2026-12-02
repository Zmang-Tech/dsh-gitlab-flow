# dsh-gitlab-flow

DeepSeek Harness (DSH) bundle: a GitLab sidebar board and a full delivery workflow — local sandbox
smoke test → commit/push → merge request → CI functional/full tests → build artifact → automatic
merge — plus the model-facing `gitlab_flow` tool.

[Apache-2.0](LICENSE) · [中文说明](docs/DETAIL.md) · [API contract](docs/CONTRACT.md)

## Screenshot

![GitLab connection screen](https://raw.githubusercontent.com/201831771214/dsh-gitlab-flow/main/images/run.png)

The connection screen: choose a local `git clone`, and the plugin detects its `origin` and
`.gitlab-ci.yml`, lets you switch branches before login, and keeps the password/token fields masked
with an eye toggle. After login the same board shows MR-gated pipeline jobs, job logs and build
artifacts. The repository address in the screenshot is a generic example.

## What you get

- **Left sidebar GitLab mark** opening a global **GitLab pipelines** board in the main column.
- **Pick a local working directory** that must be a `git clone` of the remote repository. The plugin
  reads its `origin` remote and detects the GitLab repository URL automatically, then asks you to
  sign in.
- **Manual branch switching**: the directory field has a branch selector at its top-right (also
  before login), listing local and remote branches.
- **Connect with a repository URL, username and password** (or a personal access token for 2FA
  accounts). Passwords/tokens/session cookies are stored in `ctx.credentials`; the settings page can
  reveal the saved password/token through an owner-authenticated Host action when you click the
  eye toggle, and normal snapshots never contain them.
- **Workflow control**: Start flow / Continue after fix / Abort, with inline confirmations.
- **CI board**: jobs grouped by stage, real-time job logs (2 s polling, ANSI stripped), job
  **cancel / retry / play** actions, pipeline retry.
- **Local smoke test**: run the configured command in the local checkout, read the full log and
  exit code, or let the workflow run it before committing.
- **Artifacts**: per-job `artifacts.zip` downloads (proxied by the Host so the browser never receives
  a GitLab token) with a real-time progress bar, transferred bytes, percentage and cancel; large
  artifacts stream to disk through the File System Access API. Report artifacts such as
  JUnit/coverage link to their GitLab job page.
- **Merge request**: MR state, conflicts, pipeline status, build-gated manual merge and automatic
  merge after the build job succeeds.
- **Settings**: local repo path, branches, smoke command/timeout, functional/full stage names,
  build stage/job, auto-merge and auto-play toggles, polling/timeout, commit message.
- **Agent tool** `gitlab_flow`: status, start/continue/abort, smoke, job actions, logs, artifacts,
  merge and settings. After a failure the agent can read the log, fix code, and call
  `continue_flow`; the plugin commits, pushes and waits for the new CI run.

## Install into DSH

The package is a DSH bundle whose `cordis.patch.yml` inserts the `gitlab-flow` Host row and whose
`dsh.client` declaration loads `client.js` into the Web GUI.

### From npm (recommended)

The package is published as **`dsh-gitlab-flow`** on npm:
<https://www.npmjs.com/package/dsh-gitlab-flow>.

1. Open **Plugins → Add plugin**.
2. Enter the bare package name:

   ```text
   dsh-gitlab-flow
   ```

3. Choose the npm registry in **安装源 / Install source**: the default npm registry or the mainland
   China mirror (`npmmirror`). The package is synced to `registry.npmmirror.com`; if the mirror has
   not caught up yet, install from the default source first or retry shortly.
4. Click **安装 / Install** and wait for activation.

From an agent session the same install is:

```text
plugin_manager install_bundle target = "dsh-gitlab-flow"
```

### From the Add plugin dialog (Git repository)

DSH's **Plugins → Add plugin** dialog also accepts a Git repository address, which is useful when
you want the latest source instead of the npm release:

1. Open **Plugins → Add plugin**.
2. Paste the repository address into **包名或地址 / Package or address**:

   ```text
   https://github.com/201831771214/dsh-gitlab-flow
   ```

3. Leave **安装源 / Install source** at the default (or choose the mainland-China mirror). The
   source only selects the npm registry used for package dependencies; this plugin has no npm
   dependencies, and a registry mirror does **not** replace GitHub access for the repository itself.
4. Click **安装 / Install** and wait for the plugin to be downloaded, selected and activated. If DSH
   asks whether to enable it, confirm; the `gitlab-flow` row should be active and the GitLab icon
   appears in the sidebar after a page refresh.

The same GitHub address works with the agent tool:

```text
plugin_manager install_bundle target = "https://github.com/201831771214/dsh-gitlab-flow"
```

If GitHub is unreachable from your network, use npm above, the release ZIP, or a locally cloned
directory below.

### From a git checkout (recommended for development)

```bash
git clone https://github.com/201831771214/dsh-gitlab-flow.git
```

Then in DSH open **Plugins → Add plugin** and select the cloned directory, or from an agent session:

```text
plugin_manager install_bundle target = "<absolute path to the cloned directory>"
```

The checkout itself is the bundle root (`package.json`, `index.js`, `client.js`). Reload the Web GUI
after installation.

### From the release zip

Download `dsh-gitlab-flow-<version>.zip` from
[GitHub Releases](https://github.com/201831771214/dsh-gitlab-flow/releases), unpack it, and add the
extracted `dsh-gitlab-flow-<version>/` folder in **Plugins → Add plugin**. The zip contains the
runtime files listed in `package.json` (no tests or repository metadata).

## First run

1. Click the GitLab icon in the left sidebar.
2. In **Local working directory** choose (or type) the local `git clone` directory. The plugin
   detects the `origin` URL and fills the GitLab repository URL; the branch selector at the
   top-right of the field can switch local/remote branches before or after login.
3. Enter the username and password (or expand **Use a personal access token** for 2FA accounts) and
   connect. The GitLab service URL and project path are derived from the clone; for a non-standard
   relative URL root, expand **Advanced** and fill them explicitly.
4. Open **Settings**, fill the local smoke command and adjust the test/build stage names.
5. Return to **Overview** and choose **Start full flow**.

## Workflow semantics

- CI is only read after a branch is pushed and a merge request exists; project-level pipelines are
  not shown on the board.
- Functional and full test stages must pass; the build stage must succeed and expose artifacts.
- After the build succeeds the MR is merged automatically. If merge is blocked, the run parks in
  **awaiting fix**.
- A failed smoke test or failing CI stops at **awaiting fix**. Fix the code and choose **Continue**:
  the plugin re-runs the smoke test, commits, pushes and follows the next pipeline.
- A manual branch switch makes the checkout's current branch the development branch; when it is
  already the target branch, starting a flow creates a `dsh/flow-<timestamp>` branch.

## Development

Requirements: Node.js ≥ 22, Git, and a DSH Desktop/Web profile with the plugin-authoring APIs.
There are no npm runtime dependencies; tests use Node's built-in test runner and a dependency-free
GitLab mock.

```bash
npm test                                          # mock GitLab + Host integration (19 tests)
npm run test:client                               # client bundle/registration harness (46 checks)
npm run check                                     # every glf-* class has a CSS rule
node --check client.js && node --check index.js
```

`tests/mock-gitlab.mjs` is a dependency-free GitLab mock (web password login, PAT, pipelines, jobs,
traces, artifacts, merge requests, deterministic scenario ticks). `tests/host-flow.test.mjs` drives
the real `WorkflowEngine` through success, smoke failure, CI failure + continue, manual build,
auto-merge off, PAT auth, workspace detection/branch switching and the registered Fetch routes.
`tests/client/harness.js` stubs React and the Host bridge, then checks both slot registrations,
locale parity and renders the board for every key state.

GitHub Actions runs the same checks on pushes and pull requests, and `.github/workflows/release.yml`
builds the release zip when a `v*` tag is pushed.

## Layout

| Path | Purpose |
|---|---|
| `index.js` | Host entry: plugins data dir, credentials adapter, route registration, agent tool |
| `lib/gitlab-client.js` | GitLab REST client, password web-session login, PAT, streaming artifacts |
| `lib/workflow.js` | Full-process state machine, MR/pipeline discovery, auto-merge, logs, workspace/branches |
| `lib/git-ops.js` | Git status/branch/commit/push with GIT_ASKPASS credentials (never on argv) |
| `lib/smoke.js` | Local smoke runner with timeout, process-tree kill and bounded output |
| `lib/routes.js` | Four exact authenticated Fetch routes under `/api/gitlab-flow` |
| `lib/tool.js` | `gitlab_flow` tool definition |
| `client.js` | Browser half: sidebar icon, login gate, board, dictionaries |
| `locale/*.json`, `icon.svg`, `docs/DETAIL.md` | Plugin Manager display metadata and detail page |
| `tests/` | Mock GitLab, Host integration tests, client harness |
| `docs/CONTRACT.md` | Host/Client API and snapshot contract |

## Known limitations

- Password sign-in does not work for accounts that enforce 2FA; use a personal access token.
- A self-managed GitLab under a relative URL root needs the service URL and project path supplied
  explicitly (the login card sends both when the repo URL starts with the stored service URL).
- Individual artifact file downloads depend on the path inside the job archive; the board therefore
  downloads the job archive and links report entries to GitLab instead of guessing a path.
- The local smoke test runs as the Host user in the checkout; it is not container-isolated.
- Development verification uses the mock GitLab server and the plugin's own harnesses; real-instance
  conventions (2FA, custom CI rules, approval rules) still need to be confirmed with your GitLab.

## Troubleshooting

### `ENOENT` under an old local-directory path after switching to npm

If you first installed from a local directory, removed it, and then installed `dsh-gitlab-flow`
from npm, a running DSH process can keep the old resolved path cached. The package page may show
`Plugin metadata ... ENOENT: no such file or directory, scandir '<old directory>\locale'` even
though the npm package is installed correctly.

- Restart DSH; the next boot resolves the package from the profile's npm dependency.
- Or temporarily make the old path point at the installed package. On Windows, with the old
  directory removed:

  ```powershell
  New-Item -ItemType Junction -Path '<old directory>' -Target '<profile>\node_modules\dsh-gitlab-flow'
  ```

- The plugin page and `gitlab_flow` tool start working immediately after the path resolves.

## Security

Passwords, tokens and session cookies stay in the Host's `ctx.credentials` store; normal snapshots
never include them. The settings page reads them back through an owner-authenticated Host action only
so it can show masked fields with an eye toggle. Git pushes receive credentials through a temporary
`GIT_ASKPASS` wrapper, never on
the command line. Report vulnerabilities privately via GitHub Security Advisories rather than public
issues.

## License

[Apache License 2.0](LICENSE).
