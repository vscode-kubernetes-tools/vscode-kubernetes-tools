# External command execution

Kubernetes API responses, kubeconfig data, workspace files, prompts, and tool
output are untrusted command inputs. Kubernetes admission validation is not a
client-side trust boundary: a kubeconfig can target a compromised, proxied,
emulated, or non-conformant endpoint.

## Approved pattern

Extension-owned processes use `CommandInvocation` from `src/process.ts`:

```typescript
const result = await executeCommand({
    executable: kubectlPath,
    args: ['get', kind, resourceName, '--namespace', namespace, '-o', 'json'],
    cwd,
    env,
});
```

Keep the executable and arguments separate until process creation. Do not join
arguments into command text, enable `shell: true`, or send executable text with
`Terminal.sendText`. Display strings produced by `renderArgsForDisplay` are for
logs and diagnostics only and must never become execution input.

Integrated terminals use a selected executable plus `shellArgs`. WSL commands
use the pinned system `wsl.exe` with `--exec` and individual guest arguments.

## Sink inventory

| Sink | Approved implementation |
| --- | --- |
| Buffered commands | `executeCommand` / `invokeForResultArgs` |
| Background commands | `spawnCommand` / `invokeBackgroundArgs` |
| Two-process Snap compatibility | `executeCommandPiped` with two structured invocations |
| Integrated terminals | direct `shellPath` and `shellArgs` or `runProcessInTerminal` |
| Synchronous platform probes | `executeCommandSync` |
| WSL filesystem and utility calls | pinned `wsl.exe --exec` argv |

## Reviewed exceptions

The released Helm and kubectl v1 APIs accept one command string and historically
support shell syntax. `src/api/implementation/legacy-shell.ts` is the only
extension source allowed to interpret caller-supplied shell syntax. It starts a fixed `/bin/sh` or pinned
system `cmd.exe` with `shell: false`, isolates the extension-selected launcher
prefix from caller command text, uses a fixed guest-shell bootstrap for WSL
compatibility strings, rejects unsupported non-POSIX guest shells, and bounds
output. New APIs and all
extension-owned features must use argument arrays.

Fixed shell scripts remain where a shell is part of the required semantics:

* WSL PATH discovery initializes the user's guest shell while passing the tool
  name through an environment variable and positional parameter.
* WSL kubeconfig expansion reads the guest's fixed
  `${KUBECONFIG:-$HOME/.kube/config}` expression with no interpolated data.
* The POSIX process-terminal guardian uses a fixed script and transfers the
  executable, argv, cwd, and environment over an authenticated loopback channel.
* Owned Windows commands use the pinned system Windows PowerShell executable
  to run the fixed Job Object launcher in `src/windows-process.ts`. Its C# code
  calls `CreateProcessW` with an atomic job-list attribute and kill-on-close job
  ownership. Target arguments and environment are JSON data in chunked environment
  entries, never interpolated into PowerShell or C# source. Only the v1 adapter
  requests verbatim Windows arguments for its existing single-pass `cmd.exe` boundary.
  Normal owned commands close the job on target exit before draining output, so
  surviving helpers cannot hold pipe EOF open indefinitely. The v1 shell adapter
  explicitly retains descendant output until pipe closure, preserving legacy
  shell semantics and output-limit cleanup. Terminating the supervisor's
  process handle closes the job even after the target has exited. This requires
  Windows 10+ and Windows PowerShell with `Add-Type` permitted. Launcher failures
  fail closed, without an uncontained process or PID-based fallback.
* Explicit `sh -c` arguments sent after `kubectl exec --` run inside the remote
  container, not in a local host shell.

Any new exception requires a security review, fixed syntax, documented trust
boundaries, fail-closed behavior for unknown shells, and platform-specific tests.

## Guardrails

ESLint rejects, without allowing inline suppression in extension source:

* `shelljs` imports;
* direct `child_process` imports outside `src/process.ts` and the v1 adapter;
* dynamically constructed CommonJS or ECMAScript module names;
* alternate process loaders, including `binding` and `_linkedBinding` references,
  imports, and re-exports;
* reflective reads of loader/terminal members and capture of reflective readers;
* spawn calls without a direct options object ending in literal `shell: false`,
  so dynamic keys and spreads cannot override the process launch policy;
* reflective `shell` writes (including unknown keys) through `Object.defineProperty`,
  `Reflect.defineProperty`, and `Reflect.set`, and capture of those writers;
* shell options other than a literal `shell: false`; and
* `Terminal.sendText` references in extension source.

Validation remains defense in depth. Use field-specific Kubernetes or tool
rules, but do not treat validation as a substitute for argv execution.
