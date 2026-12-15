/**
 * Profile-named Doubao one-shot subagent provider. Every accepted run starts
 * a fresh `doubao acp serve` (ACP v1 over stdio) in the delegating Session's
 * workspace and publishes only after the ACP session exists.
 *
 * @module @deer-ai/dsh-subagent-doubao
 */

import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  assertUsableCwd,
} from '@deepseek-ai/dsh-subagent'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  defaultDoubaoCommand,
  doubaoStartupFailure,
  startDoubaoRun,
} from './run.js'
import {
  DEFAULT_DOUBAO_PERMISSION_MODE,
  DOUBAO_PERMISSION_MODES,
} from './wire.js'

export const name = 'subagent-doubao'
export const inject = ['subagents', 'subprocess']

const DEFAULT_PROVIDER_NAME = 'doubao'

/** Deployment-owned command, model, permission, environment, and release settings. */
export const Config = z.object({
  /** Provider name on `ctx.subagents` (default `doubao`). */
  providerName: z.string().min(1).default(DEFAULT_PROVIDER_NAME),
  /**
   * Absolute path to the native Doubao executable. Omitted resolves this
   * machine's CLI install (`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`
   * on Windows).
   */
  command: z.string().min(1),
  /** Doubao model fixed for this instance; omitted keeps Doubao's own default. */
  model: z.string().min(1),
  /** Reasoning effort sent to Doubao; omitted keeps the model default. */
  effort: z.string().min(1),
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment.
   */
  env: z.dict(z.string()).default({}),
  /** Unattended permission posture fixed for this Provider instance. */
  permissionMode: z.union([...DOUBAO_PERMISSION_MODES])
    .default(DEFAULT_DOUBAO_PERMISSION_MODE),
  /** Grace in milliseconds between subprocess termination tiers. */
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

/**
 * @typedef {{
 *   providerName: string,
 *   command: string,
 *   model?: string,
 *   effort?: string,
 *   env: Record<string, string>,
 *   permissionMode: string,
 *   disposeGraceMs: number
 * }} ResolvedConfig
 */

/**
 * One registered Doubao transport: a fresh `doubao acp serve` per run.
 */
class DoubaoProvider {
  /**
   * @param {string} name
   * @param {import('@deepseek-ai/cordis').Context} ctx
   * @param {ResolvedConfig} config
   */
  constructor(name, ctx, config) {
    this.name = name
    this.ctx = ctx
    this.config = config
    this.capabilities = NO_START_CAPABILITIES
    this.inheritsParentContext = false
  }

  /**
   * @param {import('@deepseek-ai/dsh-subagent').ResolvedSubagentStartRequest} request
   */
  start(request) {
    let cwd
    try {
      cwd = assertUsableCwd('subagent-doubao', 'child cwd', request.cwd)
    } catch (error) {
      if (request.signal.aborted) {
        throw new Error('subagent-doubao: request was aborted before ACP server startup')
      }
      throw doubaoStartupFailure(error)
    }
    const spec = {
      cwd,
      command: this.config.command,
      ...(this.config.model === undefined ? {} : { model: this.config.model }),
      ...(this.config.effort === undefined ? {} : { effort: this.config.effort }),
      permissionMode: this.config.permissionMode,
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: (spawnSpec) => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-doubao "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    }
    return startDoubaoRun(request, spec)
  }
}

/**
 * Register one Profile-named Doubao provider.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context carrying shared
 *   subagent and subprocess services.
 * @param {object} config - registry name, optional model, permission mode,
 *   child environment, and disposal grace.
 */
export function apply(ctx, config) {
  const command = typeof config.command === 'string' && config.command.length > 0
    ? config.command
    : defaultDoubaoCommand()
  const resolved = {
    providerName: config.providerName,
    command,
    ...(typeof config.model === 'string' && config.model.length > 0 ? { model: config.model } : {}),
    ...(typeof config.effort === 'string' && config.effort.length > 0 ? { effort: config.effort } : {}),
    env: config.env,
    permissionMode: config.permissionMode,
    disposeGraceMs: config.disposeGraceMs,
  }
  assertPositiveFinite('subagent-doubao', 'disposeGraceMs', resolved.disposeGraceMs)
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-doubao: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new DoubaoProvider(
    resolved.providerName,
    ctx,
    resolved,
  ))
}
