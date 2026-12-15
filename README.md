---
description: "The one-shot Doubao subagent provider for users and maintainers choosing a delegation backend, installing a Profile bundle, or configuring an unattended Doubao delegation."
kind: "package-bundle"
---

# @deer-ai/dsh-subagent-doubao

English | [中文](README.zh.md)

## Summary

Install `@deer-ai/dsh-subagent-doubao` into a Profile when delegated work should run in a genuine, unattended Doubao session in the parent Session's workspace. Each delegation spawns a fresh `doubao acp serve` (ACP v1 over stdio) for one self-contained text task and returns only the selected answer or a safe failure diagnostic. The locally signed-in Doubao CLI stays authoritative for authentication, so the provider creates no DSH credential, and `permissionMode` selects the non-interactive approval behavior. The Bundle registers the provider and adds its delegation tool as a global tool.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Enable **Doubao subagent** in the Web or Desktop Plugins page when a task should be delegated to a Doubao model from your local CLI login.

### Prerequisites

The Doubao CLI must be installed and signed in on this machine; the provider reads no token of its own. On Windows the native executable is resolved as `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`, which bypasses the `.cmd` shim. Set `command` to an absolute path to override it.

### Installing the Bundle

Enabling the bundle installs the package through the ordinary bundle installer and selects its profile layer. The layer registers the `doubao` provider and adds `subagent_doubao` to every Agent as a global tool; it starts no child process until a delegation. Restart when the installer reports that one is required.

Switching Off deselects the layer and leaves the package installed. Enabling or switching Off registers or removes the global tool in the running Host, so live Agents see the change on their next request.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `providerName` | `doubao` | Non-empty registry name on `ctx.subagents`; each mounted instance needs a unique value |
| `command` | this machine's CLI install | Absolute path to the native Doubao executable |
| `model` | Doubao's own default | Optional model fixed for every run from this provider instance; validated against the account's model directory |
| `effort` | the model's default | Optional reasoning effort sent to Doubao |
| `permissionMode` | `bypass_permissions` | Unattended permission posture fixed for every run from this provider instance |
| `env` | `{}` | Explicit child environment layered over the credential-scrubbed parent environment |
| `disposeGraceMs` | `3000` | Grace between the shared managed-range owner's termination tiers |

| `permissionMode` value | Behavior |
|---|---|
| `bypass_permissions` | Switch the ACP session to `bypass_permissions` where supported, and still select the first offered option for any permission request |
| `auto-approve` | Answer every permission request by selecting the first offered option |
| `deny` | Decline every permission request, so a run that needs one ends in `cancelled` |

A configured `model` is checked against the model directory that `session/new` returns; a value absent from the account's directory fails the run at startup rather than silently falling back. A configured `effort` is applied with the `model` and is also subject to Doubao's accepted options for that model, which differ by model.

### Exposing the tool

The bundle inserts `tool-subagent-doubao` as a Host row, so `subagent_doubao` is a global tool visible to every preset, including minimal. Later user patches can configure or disable that row by id. To mount the provider and tool without selecting the bundle layer, insert the same rows in `cordis.patch.yml`:

```yaml
- insert:
    - id: subagent-doubao
      name: '@deer-ai/dsh-subagent-doubao'
    - id: tool-subagent-doubao
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: doubao
        toolName: subagent_doubao
        maxDepth: provider-managed
```

The tool returns the child's name after accepting the task and sends its result to the parent Agent on completion. Each external activation executes once and accepts no follow-up input or resume.

### What you get

The completion notice contains the last non-empty assistant message Doubao produced, or the stop reason with an optional safe diagnostic. Doubao runs its own agent loop and tools, so its reasoning, tool activity, and raw stderr never enter the parent Session; only the final answer is returned. No local child Session is created.

### Failure and recovery

Startup failures happen before the run is published and reject the delegation with a fixed diagnostic naming the stage (`initialize`, `session-start`, `configure`, `prompt`, `process`, or `teardown`) and a coarse category. Raw protocol text stays on Host stderr. A cancelled run settles as `aborted`; a completed turn with no non-blank answer settles as an error.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the provider drives `doubao acp serve` and where the observable behavior comes from; the full contract lives in [Use this package](#use-this-package).

### Design concept

- **One fresh process and session per run.** Every run spawns a fresh ACP server and opens exactly one session for one prompt; there is no continuation, resume, or pooling.
- **The CLI login is authoritative.** The provider creates no credential and adds no API key; it reuses the account already signed in to the local CLI, including that account's model directory.
- **Unattended by design.** Permission requests are answered or declined without a human through `permissionMode`, and any other server request fails the run.

### Source map

| File | Role |
|---|---|
| [`lib/index.js`](lib/index.js) | Plugin entry: config schema, command resolution, provider registration |
| [`lib/run.js`](lib/run.js) | The run lifecycle: spawn, publish, settlement, cancellation, disposal |
| [`lib/wire.js`](lib/wire.js) | The minimal ACP v1 JSON-RPC wire implementation |
| [`cordis.patch.yml`](cordis.patch.yml) | The Profile layer that registers the provider and contributes the delegation tool |

### Run flow

A start accepts only a non-empty sequence of text blocks and uses the child cwd selected by the subagent service. It spawns `doubao acp serve` in that directory through the subprocess seam, performs the `initialize` handshake, opens one session with `session/new`, and applies the configured model, effort, and permission posture. The run is published only after those steps succeed; any earlier failure rejects the delegation with a safe diagnostic instead.

The published run sends exactly one `session/prompt` and collects `agent_message_chunk` updates keyed by `messageId`. The last non-empty assistant message is the answer authority; thought chunks and tool-call traffic are never selected. The terminal `stopReason` maps to `completed`, `max-tokens`, `refusal`, `aborted`, or an error. Disposal closes the wire first and then terminates the managed process range, because this ACP server does not implement `session/close`.

### Wire facts

Verified against Doubao CLI 2.40.2: `initialize` requires a non-empty `clientInfo.name`; `session/prompt` takes its content array under the parameter name `prompt`, not the ACP-spec name `content`; assistant text streams as `session/update` notifications with `sessionUpdate: "agent_message_chunk"`; and the prompt request resolves with `{ stopReason }`.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Delegation only.** Doubao models cannot be selected as the main Session model. Doubao runs its own agent loop, so DSH cannot observe its per-tool steps, and only the final answer crosses back into the parent Session.
- **One model per instance.** The catalog binds subagent model selection to DSH's own LLM providers, so an external provider cannot offer per-call model choice. To expose several models, mount several instances with distinct `providerName` values and distinct tool names.
- **Local login required.** Delegation fails at startup when the CLI is missing, not signed in, or when the configured model is absent from the account's directory.
- **Not an LLM provider bridge.** Registering these models in DSH's main model selector would require reverse-engineering the upstream WebSocket protocol and credential container; that approach was evaluated and deliberately left out of scope.
