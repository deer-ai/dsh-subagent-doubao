/**
 * Minimal ACP v1 protocol adapter for `doubao acp serve`. The shared
 * JsonRpcLineTransport owns framing and request correlation; this module owns
 * the ACP method calls, the one session/prompt per run, unattended
 * permission responses, and terminal-answer selection.
 *
 * Wire facts verified against doubao-cli 2.40.2 (see acp-probe.log):
 * - initialize REQUIRES a non-empty clientInfo.name.
 * - session/new returns `models.availableModels` (the account's model
 *   directory) plus `configOptions` (model/effort/_permissions selects) and
 *   `modes` (default/auto/bypass_permissions/plan).
 * - session/prompt takes the content array under the param name `prompt`,
 *   NOT `content` (the ACP spec name is rejected with -32602).
 * - assistant text streams as session/update notifications with
 *   sessionUpdate `agent_message_chunk` and a per-message `messageId`;
 *   thoughts stream separately as `agent_thought_chunk`.
 * - the prompt request resolves with { stopReason } ('end_turn' observed).
 *
 * @module @deer-ai/dsh-subagent-doubao/wire
 */

import { errorMessage } from '@deepseek-ai/dsh-error'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'

/** @type {readonly string[]} Product-level permission postures for unattended runs. */
export const DOUBAO_PERMISSION_MODES = [
  'bypass_permissions',
  'auto-approve',
  'deny',
]

/** Safe default: request no permission prompts at all, and still auto-answer. */
export const DEFAULT_DOUBAO_PERMISSION_MODE = 'bypass_permissions'

const CLIENT_NAME = 'dsh-subagent-doubao'
const CLIENT_VERSION = '0.1.0'

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`subagent-doubao: ACP server returned invalid ${label}`)
  }
  return value
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function string(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`subagent-doubao: ACP server returned invalid ${label}`)
  }
  return value
}

/** @param {unknown} value */
function thrown(value) {
  return value instanceof Error ? value : new Error(String(value))
}

/** @param {AbortSignal} signal */
function abortError(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`subagent-doubao: ACP request aborted: ${errorMessage(signal.reason)}`)
}

/**
 * @template T
 * @param {Promise<T>} pending
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
async function raceAbort(pending, signal) {
  if (signal.aborted) {
    void pending.catch(() => {})
    throw abortError(signal)
  }
  /** @type {(error: Error) => void} */
  let rejectAbort
  const aborted = new Promise((_, reject) => { rejectAbort = reject })
  const onAbort = () => { rejectAbort(abortError(signal)) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * One ACP connection and its single session/prompt.
 *
 * The class deliberately exposes no generic request surface. Supporting
 * another ACP method must first become part of the provider contract.
 */
export class DoubaoAcpWire {
  /**
   * @param {import('node:stream').Readable} input
   * @param {import('node:stream').Writable} output
   * @param {string} permissionMode one of DOUBAO_PERMISSION_MODES
   * @param {string} [model]
   * @param {string} [effort]
   */
  constructor(input, output, permissionMode, model, effort) {
    /** @type {import('node:stream').Readable} */
    this.input = input
    /** @type {string} */
    this.permissionMode = permissionMode
    /** @type {string|undefined} */
    this.model = model
    /** @type {string|undefined} */
    this.effort = effort
    /** @type {JsonRpcLineTransport} */
    this.transport = new JsonRpcLineTransport(input, output)
    /** @type {PromiseWithResolvers<never>} */
    this.fatal = Promise.withResolvers()
    void this.fatal.promise.catch(() => {})
    /** @type {string|undefined} */
    this.sessionId = undefined
    /** @type {PromiseWithResolvers<Record<string, unknown>>|undefined} */
    this.pendingPrompt = undefined
    /** Ordered assistant message texts keyed by messageId (thoughts excluded). @type {Map<string, string>} */
    this.messages = new Map()
    /** @type {string|undefined} */
    this.diagnostic = undefined
    /** @type {boolean} */
    this.inputEnded = false
    /** @type {boolean} */
    this.terminalObserved = false
    /** @type {boolean} */
    this.closed = false

    this.transport.onRequest((method, params) => this.handleServerRequest(method, params))
    this.transport.onNotification((method, params) => {
      try {
        this.handleNotification(method, params)
      } catch (error) {
        this.fail(thrown(error))
      }
    })
    // Stable bound references so close() can detach exactly what start
    // attached.
    this._onInputError = this.onInputError.bind(this)
    this._onInputEnd = this.onInputEnd.bind(this)
    this._onOutputError = this.onOutputError.bind(this)
    this.input.on('error', this._onInputError)
    this.input.on('end', this._onInputEnd)
    output.on('error', this._onOutputError)
  }

  /** Start reading ACP frames. */
  start() {
    this.transport.start()
  }

  /**
   * Whether protocol output ended before a terminal prompt result.
   * @returns {boolean} `true` only for an early protocol close without a terminal result.
   */
  endedBeforeTerminal() {
    return this.inputEnded && !this.terminalObserved
  }

  /**
   * Perform the ACP initialize handshake.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async initialize(signal) {
    await this.guarded(this.transport.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    }, signal), signal)
  }

  /**
   * Open the run's private session and retain its identity. A configured
   * model absent from the account directory fails startup.
   * @param {string} cwd - selected child working directory.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async startSession(cwd, signal) {
    const response = object(
      await this.guarded(this.transport.request('session/new', { cwd, mcpServers: [] }, signal), signal),
      'session/new response',
    )
    this.sessionId = string(response.sessionId, 'session/new session id')
    if (this.model !== undefined) {
      const available = response.models
      if (available !== null && typeof available === 'object' && !Array.isArray(available)) {
        const models = available.availableModels
        if (Array.isArray(models) && models.length > 0) {
          const known = models.some((entry) =>
            entry !== null && typeof entry === 'object' && entry.modelId === this.model)
          if (!known) {
            throw new Error(
              `subagent-doubao: model "${this.model}" is not in the account's model directory (${models.length} models available)`,
            )
          }
        }
      }
    }
  }

  /**
   * Apply the configured model, effort, and permission posture before the
   * turn. Model/effort selection failures are startup failures; the session
   * mode switch is best-effort because request_permission answers cover it.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async configure(signal) {
    const sessionId = this.sessionId
    if (this.model !== undefined) {
      await this.guarded(this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: this.model,
      }, signal), signal)
    }
    if (this.effort !== undefined) {
      await this.guarded(this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'effort',
        value: this.effort,
      }, signal), signal)
    }
    if (this.permissionMode === 'bypass_permissions') {
      try {
        await this.guarded(this.transport.request('session/set_session_mode', {
          sessionId,
          modeId: 'bypass_permissions',
        }, signal), signal)
      } catch (_modeUnsupported) {
        // Builds without set_session_mode are still covered by the
        // request_permission answers below.
      }
    }
  }

  /**
   * Submit the one text-only task and wait for the terminal prompt result.
   * @param {readonly string[]} texts - already validated task text blocks.
   * @param {AbortSignal} signal - local cancellation for the published run.
   * @returns {Promise<{stopReason: string, category?: string}>}
   */
  async runPrompt(texts, signal) {
    const completion = Promise.withResolvers()
    this.pendingPrompt = completion
    const sessionId = this.sessionId
    let response
    try {
      response = object(await this.guarded(
        this.transport.request('session/prompt', {
          sessionId,
          prompt: texts.map(text => ({ type: 'text', text })),
        }, signal),
        signal,
      ), 'session/prompt response')
    } catch (error) {
      this.pendingPrompt = undefined
      throw error
    }
    this.pendingPrompt = undefined
    this.terminalObserved = true
    const stopReason = typeof response.stopReason === 'string' ? response.stopReason : 'unknown'
    switch (stopReason) {
      case 'end_turn':
        return { stopReason: 'completed' }
      case 'max_tokens':
        return { stopReason: 'max-tokens', category: 'limit' }
      case 'refusal':
        return { stopReason: 'refusal', category: 'product-error' }
      case 'cancelled':
        return { stopReason: 'aborted' }
      default:
        return { stopReason: 'error', category: 'invalid-result' }
    }
  }

  /**
   * Best-effort remote cancellation of the in-flight prompt. Local settlement
   * and process teardown remain authoritative when the child no longer
   * accepts protocol requests.
   */
  cancel() {
    if (this.sessionId === undefined || this.closed) return
    void this.transport.request('session/cancel', { sessionId: this.sessionId }).catch(() => {})
  }

  /**
   * The last non-empty assistant message observed for this prompt, preserving
   * exact bytes. Thoughts never count as the answer.
   * @returns {Array<{type: 'text', text: string}>}
   */
  collectOutput() {
    let selected
    for (const text of this.messages.values()) {
      if (text.trim().length > 0) selected = text
    }
    return selected !== undefined ? [{ type: 'text', text: selected }] : []
  }

  /**
   * The latest safe unattended permission fact observed for this run.
   * @returns {string|undefined}
   */
  collectDiagnostic() {
    return this.diagnostic
  }

  /** Detach JSON-RPC listeners and reject outstanding requests. Idempotent. */
  close() {
    if (this.closed) return
    this.closed = true
    this.input.off('error', this._onInputError)
    this.input.off('end', this._onInputEnd)
    this.transport.close()
  }

  /**
   * @template T
   * @param {Promise<T>} pending
   * @param {AbortSignal} signal
   * @returns {Promise<T>}
   */
  async guarded(pending, signal) {
    const withFatal = Promise.race([this.fatal.promise, pending])
    return raceAbort(withFatal, signal)
  }

  /** @param {Error} error */
  fail(error) {
    this.fatal.reject(error)
  }

  /** @param {Error} error */
  onInputError(error) {
    this.fail(error)
  }

  /** @param {Error} error */
  onOutputError(error) {
    this.fail(error)
  }

  onInputEnd() {
    this.inputEnded = true
    this.fail(new Error('subagent-doubao: ACP protocol stream closed'))
  }

  /**
   * @param {'approved'|'denied'} decision
   * @param {string} detail
   */
  recordPermissionDecision(decision, detail) {
    this.diagnostic = `Doubao unattended decision (mode: ${this.permissionMode}; decision: ${decision}): ${detail}`
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<unknown>}
   */
  handleServerRequest(method, params) {
    try {
      if (method === 'session/request_permission') {
        if (this.sessionId !== undefined && params.sessionId !== this.sessionId) {
          throw new Error('subagent-doubao: ACP permission request referenced another session')
        }
        if (this.permissionMode === 'deny') {
          this.recordPermissionDecision('denied', 'the provider denies tool permissions in unattended mode')
          return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        }
        const options = params.options
        const first = Array.isArray(options) && options.length > 0 ? options[0] : undefined
        const optionId = first !== undefined && typeof first.optionId === 'string' ? first.optionId : undefined
        if (optionId === undefined) {
          this.recordPermissionDecision('denied', 'the server offered no selectable permission option')
          return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        }
        const name = typeof first.name === 'string' ? first.name : optionId
        this.recordPermissionDecision('approved', `selected "${name}" without an interactive user`)
        return Promise.resolve({ outcome: { outcome: 'selected', optionId } })
      }
      // No fs/terminal client capabilities are advertised; any other server
      // request is a protocol violation for this provider.
      throw new Error(`subagent-doubao: unsupported ACP request ${JSON.stringify(method)}`)
    } catch (error) {
      const normalized = thrown(error)
      this.fail(normalized)
      return Promise.reject(normalized)
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  handleNotification(method, params) {
    if (method !== 'session/update') return
    if (this.sessionId !== undefined && params.sessionId !== this.sessionId) return
    const update = object(params.update, 'session/update update')
    if (update.sessionUpdate === 'agent_message_chunk') {
      const messageId = string(update.messageId, 'agent_message_chunk message id')
      const content = object(update.content, 'agent_message_chunk content')
      if (content.type !== 'text' || typeof content.text !== 'string') {
        throw new Error('subagent-doubao: ACP server returned an invalid message chunk')
      }
      this.messages.set(messageId, (this.messages.get(messageId) ?? '') + content.text)
      return
    }
    // agent_thought_chunk, tool_call, tool_call_update, plan,
    // config_option_update, current_mode_update, available_commands_update:
    // non-answer traffic; the last non-empty assistant message stays the
    // answer authority. Unknown forward-compat variants are tolerated.
  }
}
