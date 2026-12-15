---
description: "面向用户与维护者的一次性 Doubao subagent 提供方，用于选择委派后端、安装 Profile bundle 或配置无人值守的 Doubao 委派。"
kind: "package-bundle"
---

# @deer-ai/dsh-subagent-doubao

[English](README.md) | 中文

## 概述

当委派工作需要在父会话工作区中的真实无人值守 Doubao 会话内运行时，把 `@deer-ai/dsh-subagent-doubao` 安装进 Profile。每次委派都会为一个自包含文本任务启动全新的 `doubao acp serve`（ACP v1 over stdio），并且只返回所选答案或安全失败诊断。本机已登录的 Doubao CLI 继续作为身份验证的权威来源，因此本提供方不创建任何 DSH 凭据，而 `permissionMode` 选择非交互式审批行为。Bundle 注册该提供方，并以全局工具形式添加其委派工具。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [已知限制与未做的工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

当任务需要委派给本机 CLI 登录下的 Doubao 模型时，在 Web 或 Desktop 插件页面启用 **Doubao 子智能体**。

### 前置条件

本机必须已安装并登录 Doubao CLI；本提供方不读取自己的任何 token。在 Windows 上，原生可执行文件解析为 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`，从而绕开 `.cmd` 垫片。用 `command` 指定绝对路径可覆盖它。

### 安装 Bundle

启用 bundle 会通过常规 bundle 安装器安装该包并选择其 profile 层。该层注册 `doubao` 提供方，并把 `subagent_doubao` 作为全局工具添加到每个 Agent；在发生委派之前不会启动任何子进程。安装器提示需要重启时再重启。

关闭会取消选择该层并保留已安装的包。启用或关闭都会在运行中的 Host 里注册或移除该全局工具，因此在线的 Agent 会在下一次请求时看到变化。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `providerName` | `doubao` | `ctx.subagents` 上的非空注册名；每个挂载实例需要唯一值 |
| `command` | 本机 CLI 安装位置 | 原生 Doubao 可执行文件的绝对路径 |
| `model` | Doubao 自身默认 | 该提供方实例每次运行固定的可选模型；会按账号模型目录校验 |
| `effort` | 该模型默认 | 可选，发送给 Doubao 的推理档位 |
| `permissionMode` | `bypass_permissions` | 该提供方实例每次运行固定的无人值守权限姿态 |
| `env` | `{}` | 在已剥离凭据的父环境之上叠加的显式子进程环境 |
| `disposeGraceMs` | `3000` | 共享托管区间终止层级之间的宽限时间 |

| `permissionMode` 取值 | 行为 |
|---|---|
| `bypass_permissions` | 在受支持时把 ACP 会话切到 `bypass_permissions`，并且仍对任何权限请求选择第一个选项 |
| `auto-approve` | 对每个权限请求选择第一个提供的选项 |
| `deny` | 拒绝每个权限请求，因此需要权限的运行会以 `cancelled` 结束 |

配置的 `model` 会与 `session/new` 返回的模型目录校验；若该值不在账号目录中，运行会在启动阶段直接失败，而不是静默回退。配置的 `effort` 与 `model` 一同下发，同样受 Doubao 对该模型所接受选项的限制，而各模型的档位列表并不相同。

### 暴露工具

bundle 以 Host 行插入 `tool-subagent-doubao`，因此 `subagent_doubao` 是对每个 preset（包括 minimal）都可见的全局工具。后续用户补丁可以按 id 配置或禁用该行。若要在不选择 bundle 层的情况下挂载提供方与工具，在 `cordis.patch.yml` 中插入同样的行：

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

工具在接受任务后返回子代理名称，并在完成时把结果发送给父 Agent。每次外部激活只执行一次，不接受后续输入或恢复。

### 你会得到什么

完成通知包含 Doubao 产出的最后一条非空助手消息，或停止原因加可选的安全诊断。Doubao 运行自己的 agent 循环与工具，因此它的推理、工具活动与原始 stderr 不会进入父会话；只有最终答案被返回。不会创建本地子会话。

### 失败与恢复

启动失败发生在运行发布之前，会以固定诊断拒绝该次委派，诊断中给出阶段（`initialize`、`session-start`、`configure`、`prompt`、`process` 或 `teardown`）与粗略分类。原始协议文本留在 Host stderr。被取消的运行以 `aborted` 结算；已完成但没有非空答案的回合以错误结算。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 —— 点击展开</summary>

本节说明本提供方如何驱动 `doubao acp serve`，以及可观察行为来自何处；完整契约见[使用本包](#use-this-package)。

### 设计概念

- **每次运行一个全新进程与会话。** 每次运行都启动全新的 ACP 服务端，并为一条提示只打开一个会话；没有续接、恢复或池化。
- **CLI 登录是权威来源。** 本提供方不创建凭据、不添加 API key；它复用本机 CLI 已登录的账号，包括该账号的模型目录。
- **默认无人值守。** 权限请求通过 `permissionMode` 在无人参与下被应答或拒绝，任何其他服务端请求都会使该次运行失败。

### 源码地图

| 文件 | 角色 |
|---|---|
| [`lib/index.js`](lib/index.js) | 插件入口：配置 schema、命令解析、提供方注册 |
| [`lib/run.js`](lib/run.js) | 运行生命周期：spawn、发布、结算、取消、销毁 |
| [`lib/wire.js`](lib/wire.js) | 最小 ACP v1 JSON-RPC 协议实现 |
| [`cordis.patch.yml`](cordis.patch.yml) | 注册提供方并贡献委派工具的 Profile 层 |

### 运行流程

启动只接受非空的文本块序列，并使用 subagent 服务选定的子工作目录。它经 subprocess seam 在该目录启动 `doubao acp serve`，完成 `initialize` 握手，用 `session/new` 打开一个会话，然后应用配置的 model、effort 与权限姿态。只有这些步骤全部成功后运行才被发布；任何更早的失败都会以安全诊断拒绝该次委派。

已发布的运行只发送一次 `session/prompt`，并按 `messageId` 聚合 `agent_message_chunk` 更新。最后一条非空助手消息是答案权威；思考块与工具调用流量永不被选中。终止 `stopReason` 映射为 `completed`、`max-tokens`、`refusal`、`aborted` 或错误。销毁时先关闭 wire 再终止托管进程区间，因为该 ACP 服务端不实现 `session/close`。

### 协议事实

已针对 Doubao CLI 2.40.2 实测：`initialize` 要求非空 `clientInfo.name`；`session/prompt` 的内容数组参数名是 `prompt`，而非 ACP 规范里的 `content`；助手文本以 `session/update` 通知流式送达，`sessionUpdate` 为 `"agent_message_chunk"`；提示请求以 `{ stopReason }` 结算。

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与未做的工作

- **仅限委派。** Doubao 模型无法被选为主会话模型。Doubao 运行自己的 agent 循环，因此 DSH 看不到它的逐工具步骤，只有最终答案回到父会话。
- **每实例一个模型。** 目录把子代理模型选择绑定到 DSH 自己的 LLM provider，因此外部提供方无法提供逐次调用的模型选择。要暴露多个模型，请挂载多个实例，各自使用不同的 `providerName` 与不同的工具名。
- **需要本机登录。** 当 CLI 缺失、未登录，或配置的模型不在账号目录中时，委派会在启动阶段失败。
- **不是 LLM provider 桥。** 若要在 DSH 主模型选择器中注册这些模型，需要逆向上游 WebSocket 协议与凭据容器；该方案经评估后被有意排除在范围之外。
