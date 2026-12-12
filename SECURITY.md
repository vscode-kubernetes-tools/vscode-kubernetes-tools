## Reporting Security Issues

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them via our [private vulnerability report form](https://github.com/vscode-kubernetes-tools/vscode-kubernetes-tools/security/advisories/new).

Please include the requested information listed below (as much as you can provide) to help us better understand the nature and scope of the possible issue:

  * Type of issue (e.g. buffer overflow, SQL injection, cross-site scripting, etc.)
  * Full paths of source file(s) related to the manifestation of the issue
  * The location of the affected source code (tag/branch/commit or direct URL)
  * Any special configuration required to reproduce the issue
  * Step-by-step instructions to reproduce the issue
  * Proof-of-concept or exploit code (if possible)
  * Impact of the issue, including how an attacker might exploit the issue

This information will help us triage your report more quickly.

## Preferred Languages

We prefer all communications to be in English.

## External Command Trust Model

A selected kubeconfig and its Kubernetes endpoint are not trusted to return
shell-safe data. Resource metadata, namespaces, container names, contexts,
selectors, annotations, workspace content, and tool output remain data through
process creation.

Extension-owned execution uses an executable plus an argument array, keeps shell
parsing disabled, uses `wsl.exe --exec` for WSL, and launches integrated terminals
with `shellPath` and `shellArgs` instead of executable text. Display strings are
never reused for execution. See the [maintainer command-execution policy](docs/maintenance/external-commands.md).

The earlier workspace-settings vulnerability had a separate trust boundary:
workspace configuration selected an executable. Tool-path settings remain
machine-scoped, but that does not make cluster-returned values shell-safe.
