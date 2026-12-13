/**
 * dsh-cordis-ptc - the Creator preset gets PTC and loses the workflow tool, at runtime.
 *
 * Adapted for DSH 0.3.0-rc.1:
 *   - Kernel 0.3.0 replaced `tools.setExecutor(new PtcExecutor(...))` with
 *     `@deepseek-ai/dsh-tool-registry-ptc`'s `PtcToolRegistry` and `mountRoot()`,
 *     which registers the `run_code` root tool registry in `agent.ctx`'s scope via
 *     `ctx.tools.setRoot(registry)` and adds `tools:ptc-only` / `tools:sdk` prompt
 *     sections.
 *   - `tools.restrict({ deny: ['workflow'] })` is applied in the agent's scope before
 *     mounting the PTC root (if `workflow` is visible in that scope).
 *
 * Neither half may throw into `agent/created`: a throw there fails session creation
 * or resume. Every call is guarded, and a scope that already owns a root registry
 * keeps the one it inherits.
 *
 * @module dsh-cordis-ptc
 */
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'

/** Package name the loader mounts this row as. */
export const name = 'dsh-cordis-ptc'

/**
 * Required services. `ptcRuntime` is NOT listed on purpose: the mode-dependent wait
 * lives inside {@link apply}, so a profile that composes no PTC runtime keeps this
 * row active and silent rather than permanently pending.
 */
export const inject = ['agentPresets']

/** The one preset this plugin touches (the Creator preset). */
export const PRESET = 'cordis'

/** The execution mode that preset's models see. */
export const MODE = 'ptc'

/** Inherited tools that preset's agents must not see. */
export const DENY = ['workflow']

/**
 * Services `PtcToolRegistry` needs when mounted in an agent's scope.
 */
const EXECUTOR_SERVICES = ['tools', 'systemPrompt', 'ptcRuntime']

/**
 * Agents already committed to, so a second `agent/created` for the same agent is
 * a no-op instead of a duplicate mount error.
 */
const armed = new WeakSet()

/** Log a degradation without letting the logger itself become the failure. */
function warn(ctx, message, error) {
  try {
    const detail = error === undefined ? '' : ': ' + (error?.message ?? String(error))
    ctx.logger?.warn?.('[dsh-cordis-ptc] ' + message + detail)
  } catch {}
}

/**
 * Mount a scoped `PtcToolRegistry` (`run_code`) for one Creator agent.
 * Best effort: if the scope already owns a root registry or lacks a service,
 * the inherited root stays in force.
 *
 * @param ctx plugin context, for logging.
 * @param agent the agent being armed.
 */
function presentPtc(ctx, agent) {
  agent.ctx.inject(EXECUTOR_SERVICES, (scope) => {
    try {
      new PtcToolRegistry(scope, {
        name: 'run_code',
        config: {},
        host: 'bound',
      }).mountRoot()
    } catch (error) {
      // "Only one root tool registry may be installed in each scope", or a service
      // could not be reached: the inherited root stays in force.
      warn(ctx, 'PTC root registry not installed for ' + String(agent.id), error)
    }
  })
}

/**
 * Arm one agent, if it belongs to the Creator preset. Never throws.
 *
 * @param ctx plugin (or its ptcRuntime child) context, used for the preset lookup.
 * @param agent the agent `agent/created` just announced.
 * @returns {'out-of-scope'|'duplicate'|'absent'|'armed'}
 */
export function armAgent(ctx, agent) {
  if (armed.has(agent)) return 'duplicate'
  if (ctx.agentPresets.composedPreset(agent.ctx) !== PRESET) return 'out-of-scope'
  const tools = agent.ctx.get('tools')
  if (tools === undefined) return 'absent'
  armed.add(agent)
  // Restrict `workflow` before mounting the PTC root so the inherited binding list
  // excludes `workflow` when PtcToolRegistry renders the SDK / binds entries.
  try {
    if (tools.get('workflow', agent) !== undefined) tools.restrict({ deny: [...DENY] })
  } catch (error) {
    warn(ctx, 'workflow restriction failed for ' + String(agent.id), error)
  }
  try {
    presentPtc(ctx, agent)
  } catch (error) {
    warn(ctx, 'PTC presentation failed for ' + String(agent.id), error)
  }
  return 'armed'
}

/**
 * Wait for the PTC runtime, then arm every Creator agent as it is created.
 *
 * @param ctx plugin context.
 */
export function apply(ctx) {
  ctx.inject(['ptcRuntime'], (runtimeCtx) => {
    runtimeCtx.on('agent/created', (payload) => {
      try {
        armAgent(runtimeCtx, payload.agent)
      } catch (error) {
        warn(runtimeCtx, 'arming failed', error)
      }
    }, { global: true })
    // 0.3.0-rc.1: new sessions start with the default preset (`standard`) and emit
    // `agent/created` once; switching the preset in UI before the first turn calls
    // `agentPresets.select()` which recomposes `agent.ctx` in-place and emits
    // `agent-preset/selected` without re-emitting `agent/created`.
    runtimeCtx.on('agent-preset/selected', (sessionId, agentPreset) => {
      if (agentPreset !== PRESET) return
      try {
        const agent = runtimeCtx.get('agents')?.get?.(sessionId)
        if (agent !== undefined) armAgent(runtimeCtx, agent)
      } catch (error) {
        warn(runtimeCtx, 'arming on preset switch failed', error)
      }
    }, { global: true })
    runtimeCtx.logger?.info?.(
      '[dsh-cordis-ptc] armed: preset "' + PRESET + '" runs ' + MODE
      + ', ' + DENY.join('/') + ' restricted per agent',
    )
  })
}
