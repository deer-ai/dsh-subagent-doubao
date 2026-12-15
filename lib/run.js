/**
 * One-shot Doubao child lifecycle: spawn `doubao acp serve` through the
 * subprocess seam, publish only after initialization and session creation,
 * flatten post-publication failures into results, and dispose to whole-range
 * quiescence.
 *
 * @module @deer-ai/dsh-subagent-doubao/run
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  settleRunResult,
  subprocessRunHandle,
} from '@deepseek-ai/dsh-subagent'
import { DoubaoAcpWire, DEFAULT_DOUBAO_PERMISSION_MODE } from './wire.js'

/** Default grace between subprocess termination tiers. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000

/**
 * @typedef {{
 *   stage: 'initialize'|'session-start'|'configure'|'prompt'|'process'|'teardown',
 *   category: 'unknown'|'process'|'transport'|'product-error'|'invalid-result'|'limit',
 *   httpStatus?: number,
 *   outcome?: {exitCode?: number|null, signal?: string|null}
 * }} DoubaoFailureFacts
 */

/**
 * @param {DoubaoFailureFacts} facts
 * @returns {string}
 */
function failureDiagnostic(facts) {
  const fields = [
    'product: Doubao',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ]
  if (facts.httpStatus !== undefined) {
    fields.push(`HTTP status: ${facts.httpStatus}`)
  }
  if (facts.outcome !== undefined && facts.outcome !== null) {
    if (facts.outcome.exitCode !== null && facts.outcome.exitCode !== undefined) {
      fields.push(`exit code: ${facts.outcome.exitCode}`)
    }
    if (facts.outcome.signal !== null && facts.outcome.signal !== undefined) {
      fields.push(`signal: ${facts.outcome.signal}`)
    }
  }
  return `Product subagent failure (${fields.join('; ')})`
}

/** Fixed safe startup facts for an unpublished Host failure. */
export class DoubaoRunFailure extends Error {
  /**
   * @param {DoubaoFailureFacts} facts
   * @param {unknown} [cause]
   */
  constructor(facts, cause) {
    super(`subagent-doubao: ${failureDiagnostic(facts)}`, cause === undefined ? undefined : { cause })
    this.name = 'DoubaoRunFailure'
    this.facts = facts
  }
}

/**
 * Hide an unpublished Host failure behind fixed safe startup facts.
 * @param {unknown} cause
 * @returns {Error}
 */
export function doubaoStartupFailure(cause) {
  return new DoubaoRunFailure({ stage: 'initialize', category: 'unknown' }, cause)
}

/**
 * Resolve the native Doubao executable for this platform. The wrapper
 * (`doubao.cmd` under Volta) cannot be spawned directly and may prompt for
 * updates, so the native binary behind the stable `current` link is used.
 * @returns {string}
 */
export function defaultDoubaoCommand() {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    return local
      ? join(local, 'doubao_cli', 'app', 'current', 'doubao.exe')
      : 'doubao.exe'
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao')
  }
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return join(xdg, 'doubao_cli', 'app', 'current', 'doubao')
}

/**
 * Fully resolved inputs for one `doubao acp serve` run.
 * @typedef {{
 *   cwd: string,
 *   command: string,
 *   model?: string,
 *   effort?: string,
 *   permissionMode: string,
 *   env: Record<string, string>,
 *   disposeGraceMs: number,
 *   spawn: (spec: any) => any,
 *   onError?: (error: Error, stopReason: string) => void
 * }} DoubaoRunSpec
 */

/**
 * @param {unknown} value
 * @returns {Error}
 */
function thrown(value) {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Validate and preserve the one-shot task before crossing the process
 * boundary.
 * @param {readonly Array<{type: string, text?: string}>} prompt
 * @returns {string[]} the exact non-empty text block sequence.
 */
export function textTask(prompt) {
  if (prompt.length === 0) {
    throw new Error('subagent-doubao: the one-shot task must contain only text blocks')
  }
  const texts = []
  for (const block of prompt) {
    if (block.type !== 'text') {
      throw new Error('subagent-doubao: the one-shot task must contain only text blocks')
    }
    texts.push(block.text)
  }
  if (texts.every(text => text.trim().length === 0)) {
    throw new Error('subagent-doubao: the one-shot task must not be empty')
  }
  return texts
}

/**
 * Close the private wire, terminate the managed range, and wait for the
 * subprocess owner to prove it is quiescent.
 * @param {DoubaoAcpWire} wire
 * @param {any} child
 */
async function disposeDoubaoChild(wire, child) {
  // The doubao ACP server does not implement session/close (verified:
  // -32601 Method not found); process teardown releases the session.
  wire.close()
  /** @type {{exitCode?: number|null, signal?: string|null}|undefined} */
  let outcome
  void child.done.then(
    (value) => { outcome = value },
    () => {},
  )
  try {
    child.stdin?.end()
  } catch (_stdinAlreadyClosed) {
    // A concurrently closed stdin does not change range ownership below.
  }
  child.terminate()
  try {
    await child.waitForExit()
  } catch (error) {
    throw new DoubaoRunFailure({ stage: 'teardown', category: 'unknown', outcome }, thrown(error))
  }
  await child.done.catch(() => {})
}

/**
 * Start the real `doubao acp serve` child and publish its one-shot run.
 * @param {{prompt: readonly Array<{type: string, text?: string}>, cwd: string, signal: AbortSignal}} request
 * @param {DoubaoRunSpec} spec
 * @returns {Promise<import('@deepseek-ai/dsh-subagent').SubagentRun>}
 */
export async function startDoubaoRun(request, spec) {
  const texts = textTask(request.prompt)
  if (request.signal.aborted) {
    throw new Error('subagent-doubao: request was aborted before ACP server startup')
  }
  if (!existsSync(spec.command)) {
    throw new DoubaoRunFailure({
      stage: 'initialize',
      category: 'process',
    }, new Error(`subagent-doubao: doubao executable not found at ${spec.command}`))
  }

  let child
  try {
    child = spec.spawn({
      argv: [spec.command, 'acp', 'serve'],
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error) {
    throw new DoubaoRunFailure({ stage: 'initialize', category: 'process' }, thrown(error))
  }

  const wire = new DoubaoAcpWire(
    child.stdout,
    child.stdin,
    spec.permissionMode,
    spec.model,
    spec.effort,
  )
  const onStderr = (chunk) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    try {
      // Synchronous fd forwarding preserves byte order without owning a
      // backpressure queue.
      writeFileSync(process.stderr.fd, bytes)
    } catch (_hostStderrWriteFailed) {
      // Host stderr is an observation sink, not a child-run failure authority.
    }
  }
  const onStderrError = () => {
    // Stderr observation is auxiliary. JSON-RPC and child.done remain the
    // only terminal authorities if the diagnostic stream itself fails.
  }
  child.stderr?.on('data', onStderr)
  child.stderr?.on('error', onStderrError)
  /** @returns {Promise<void>} */
  const disposeProcess = async () => {
    try {
      await disposeDoubaoChild(wire, child)
      // Let stderr already queued by the process close reach the Host before
      // its forwarding listeners are detached.
      await new Promise((resolve) => { setImmediate(resolve) })
    } finally {
      child.stderr?.off('data', onStderr)
      child.stderr?.off('error', onStderrError)
    }
  }

  /** @type {DoubaoFailureFacts|undefined} */
  let processFailureFacts
  const processFailure = child.done.then(
    (outcome) => {
      processFailureFacts = { stage: 'process', category: 'process', outcome }
      throw new DoubaoRunFailure(processFailureFacts)
    },
    (error) => {
      processFailureFacts = { stage: 'process', category: 'unknown' }
      throw new DoubaoRunFailure(processFailureFacts, thrown(error))
    },
  )
  // A normal post-result dispose also closes the process. Keep its expected
  // late rejection observed when the terminal result settles first.
  processFailure.catch(() => {})

  const runAbort = new AbortController()
  const requestCancel = () => {
    if (runAbort.signal.aborted) return
    runAbort.abort(new Error('subagent-doubao: run cancelled locally'))
    wire.cancel()
  }
  const onAbort = () => { requestCancel() }
  request.signal.addEventListener('abort', onAbort, { once: true })

  let startupStage = /** @type {'initialize'|'session-start'|'configure'} */ ('initialize')
  try {
    wire.start()
    await Promise.race([wire.initialize(request.signal), processFailure])
    startupStage = 'session-start'
    await Promise.race([wire.startSession(spec.cwd, request.signal), processFailure])
    startupStage = 'configure'
    await Promise.race([wire.configure(request.signal), processFailure])
  } catch (error) {
    request.signal.removeEventListener('abort', onAbort)
    const cancelledBeforeCleanup = runAbort.signal.aborted
    if (!(error instanceof DoubaoRunFailure) && !cancelledBeforeCleanup) {
      // Node reports stdout EOF before the child close that owns its outcome.
      await new Promise((resolve) => { setImmediate(resolve) })
    }
    const failure = new DoubaoRunFailure({
      stage: startupStage,
      category: 'unknown',
      outcome: error instanceof DoubaoRunFailure
        ? error.facts.outcome
        : processFailureFacts?.outcome,
    }, thrown(error))
    try {
      await disposeProcess()
    } catch (disposeError) {
      const cleanupFailure = thrown(disposeError)
      throw new AggregateError(
        [failure, cleanupFailure],
        `${failure.message}; ${cleanupFailure.message}`,
      )
    }
    if (cancelledBeforeCleanup) {
      throw new Error('subagent-doubao: request was aborted before run publication')
    }
    try {
      request.signal.throwIfAborted()
    } catch {
      throw new Error('subagent-doubao: request was aborted before run publication')
    }
    throw failure
  }

  const collectOutput = () => wire.collectOutput()
  /** @type {string|undefined} */
  let diagnostic
  /**
   * @param {DoubaoFailureFacts} facts
   * @returns {string}
   */
  const recordFailureDiagnostic = (facts) => {
    const failure = failureDiagnostic(facts)
    const permission = wire.collectDiagnostic()
    diagnostic = permission === undefined
      ? failure
      : `${failure}\n${permission}`
    return diagnostic
  }
  /**
   * @param {DoubaoFailureFacts} facts
   * @returns {DoubaoFailureFacts}
   */
  const withProcessOutcome = (facts) => {
    const outcome = processFailureFacts?.outcome
    return outcome === undefined ? facts : { ...facts, outcome }
  }
  const publishedProcessFailure = processFailure.catch(
    async (error) => {
      // Frames already queued by the exiting server remain authoritative.
      await new Promise((resolve) => { setImmediate(resolve) })
      throw error
    },
  )
  const result = settleRunResult({
    attempt: async () => {
      try {
        const terminal = await Promise.race([
          wire.runPrompt(texts, runAbort.signal),
          publishedProcessFailure,
        ])
        if (terminal.stopReason === 'completed') {
          const output = collectOutput()
          if (output.length === 0) {
            throw new DoubaoRunFailure({
              stage: 'prompt',
              category: 'invalid-result',
            }, new Error('subagent-doubao: Doubao completed without an answer'))
          }
          return { output, stopReason: 'completed' }
        }
        // Let stderr already queued with the terminal frame reach the Host
        // before the non-completed result settles.
        await new Promise((resolve) => { setImmediate(resolve) })
        const facts = withProcessOutcome({
          stage: 'prompt',
          category: terminal.category === undefined ? 'unknown' : terminal.category,
        })
        const output = collectOutput()
        return {
          output,
          stopReason: terminal.stopReason === 'error' ? 'error' : terminal.stopReason,
          diagnostic: recordFailureDiagnostic(facts),
        }
      } catch (error) {
        // Give stderr data already queued in Node one turn to reach the Host
        // before error settlement.
        await new Promise((resolve) => { setImmediate(resolve) })
        const endedBeforeTerminal = wire.endedBeforeTerminal()
        const facts = error instanceof DoubaoRunFailure
          ? error.facts
          : withProcessOutcome({
            stage: 'prompt',
            category: endedBeforeTerminal && processFailureFacts !== undefined
              ? 'process'
              : 'transport',
          })
        recordFailureDiagnostic(facts)
        throw error instanceof DoubaoRunFailure
          ? error
          : new DoubaoRunFailure(facts, thrown(error))
      }
    },
    collectOutput,
    collectDiagnostic: () => diagnostic,
    cancelled: () => runAbort.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  })

  return subprocessRunHandle({
    id: brandString(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: disposeProcess,
  })
}

export { DEFAULT_DOUBAO_PERMISSION_MODE }
