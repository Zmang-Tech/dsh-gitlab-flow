# Changelog

## 0.1.8

- Unified the plugin author to **Zmang-Tech** on GitHub and npm.

## 0.1.7

- Moved the repository to **Zmang-Tech/dsh-gitlab-flow**; package, README and documentation links
  now point to the new organization.
- CI runs on both `main` and `dev`.
- Carries forward the package author from 0.1.6.

## 0.1.6

- Set the package author to the organization.

## 0.1.5

- A refresh now replaces the previous read diagnostics instead of appending to them. A successful
  refresh clears stale socket errors, repeated failures are deduplicated, and the diagnostics
  banner can be dismissed until a new error appears.

## 0.1.4

- Artifact downloads now stream through the browser with a real-time progress bar, transferred
  bytes, percentage and a cancel action. Uses the File System Access API when available so large
  build artifacts are written directly to disk; falls back to the browser download when streaming
  is unavailable.

## 0.1.3

- Keep saved password/token values visible in Settings as masked fields with an eye toggle. A new
  owner-authenticated Host action reveals the stored credentials on demand; normal snapshots never
  include secrets.
- Keep entered secrets in the form after saving instead of clearing them.

## 0.1.2

- Publish the bundle to npm as `dsh-gitlab-flow`; the Add plugin dialog now installs it by bare
  package name (npm official or the mainland-China mirror).
- Document npm, GitHub, Release ZIP and local-clone installation paths.

## 0.1.1

- Document the **Plugins → Add plugin** install path: GitHub repository URL, install-source/mirror
  scope, equivalent `plugin_manager install_bundle` target, and Release ZIP / local-clone fallbacks.
- Sync the updated README and detail document into the release bundle.

## 0.1.0

- Initial release: GitLab sidebar board, local smoke test, commit/push/MR workflow, MR-gated CI
  monitoring, build-gated auto-merge, artifact downloads, workspace detection with branch switching,
  credential-backed login, and the `gitlab_flow` agent tool.
