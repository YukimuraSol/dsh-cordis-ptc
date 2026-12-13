/**
 * dsh-cordis-ptc self-check (DSH 0.3.0-rc.1).
 *
 * Run: node self-check.mjs   (exit 0 = pass)
 */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { DENY, MODE, PRESET, apply, armAgent, inject } from './lib/index.js'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log((ok ? 'ok   ' : 'FAIL ') + label + '  actual=' + JSON.stringify(actual) + (ok ? '' : '  expected=' + JSON.stringify(expected)))
}

async function waitFor(read, done, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value
    try {
      value = read()
    } catch {
      value = undefined
    }
    if (value !== undefined && done(value)) return value
    if (Date.now() > deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function makeCtx({ preset, services = {} } = {}) {
  const listeners = new Map()
  const ctx = {
    agentPresets: { composedPreset: () => preset },
    logger: { info: () => {}, warn: () => {} },
    get: (name) => services[name],
    on: (event, listener) => { listeners.set(event, listener) },
    inject(deps, callback) {
      const missing = deps.filter((dep) => ctx.get(dep) === undefined)
      if (missing.length === 0) callback(ctx)
      return { missing }
    },
  }
  return { ctx, listeners }
}

const emptyCalls = () => ({ restrict: [], injected: [], roots: [] })

let agentSeq = 0
function makeAgent(calls, { setRootThrows = false } = {}) {
  agentSeq += 1
  const tools = {
    get: (tool) => (tool === 'workflow' ? { name: 'workflow' } : undefined),
    restrict: (filter) => { calls.restrict.push(filter) },
    setRoot: (registry) => {
      if (setRootThrows) throw new Error('Only one root tool registry may be installed in each scope')
      calls.roots.push(registry)
      return () => {}
    },
  }
  const scope = {
    tools,
    systemPrompt: {
      getSectionOrder: () => 0,
      section: () => () => {},
    },
    logger: { info: () => {}, warn: () => {} },
    get: (name) => (name === 'tools' ? tools : undefined),
    on: () => {},
    effect: (fn) => {
      const gen = fn()
      if (gen && typeof gen.next === 'function') {
        for (;;) {
          const step = gen.next()
          if (step.done) break
        }
      }
      return () => {}
    },
  }
  return {
    id: 'session-' + String(agentSeq),
    ctx: {
      get: (name) => (name === 'tools' ? tools : undefined),
      inject: (deps, callback) => {
        calls.injected.push(deps)
        callback(scope)
        return { deps }
      },
    },
  }
}

// 1. Wiring & 0.3.0 PtcToolRegistry mounting (startup + resume)
{
  const calls = emptyCalls()
  const { ctx, listeners } = makeCtx({ preset: PRESET, services: { ptcRuntime: {} } })
  apply(ctx)
  check('apply registers agent/created and agent-preset/selected listeners', [...listeners.keys()], ['agent/created', 'agent-preset/selected'])

  let thrown = ''
  try {
    listeners.get('agent/created')({ agent: makeAgent(calls), source: 'resume' })
  } catch (error) {
    thrown = error.message
  }
  check('listener does not throw', thrown, '')
  check('executor services requested', calls.injected, [['tools', 'systemPrompt', 'ptcRuntime']])
  check('one root registry mounted', calls.roots.length, 1)
  check('it is a PtcToolRegistry', calls.roots[0] instanceof PtcToolRegistry, true)
  check('restrict applied', calls.restrict, [{ deny: DENY }])
}

// 2. Scope that already owns a root registry keeps it; arming still succeeds quietly.
{
  const calls = emptyCalls()
  const { ctx } = makeCtx({ preset: PRESET, services: { ptcRuntime: {} } })
  let thrown = ''
  let result
  try {
    result = armAgent(ctx, makeAgent(calls, { setRootThrows: true }))
  } catch (error) {
    thrown = error.message
  }
  check('root conflict: no throw', thrown, '')
  check('root conflict: still armed', result, 'armed')
  check('root conflict: restrict applied', calls.restrict, [{ deny: DENY }])
}

// 3. Unexpected failure inside listener is reported, not propagated.
{
  const { ctx, listeners } = makeCtx({ preset: PRESET, services: { ptcRuntime: {} } })
  apply(ctx)
  let thrown = ''
  try {
    listeners.get('agent/created')({ agent: { id: 'broken', ctx: { get: () => { throw new Error('registry gone') } } } })
  } catch (error) {
    thrown = error.message
  }
  check('broken agent: listener does not throw', thrown, '')
}

// 4. Idempotence
{
  const calls = emptyCalls()
  const { ctx } = makeCtx({ preset: PRESET, services: { ptcRuntime: {} } })
  const agent = makeAgent(calls)
  check('first arm', armAgent(ctx, agent), 'armed')
  check('second arm', armAgent(ctx, agent), 'duplicate')
  check('idempotent: one root request', calls.injected.length, 1)
  check('idempotent: restrict called once', calls.restrict, [{ deny: DENY }])
}

// 5. Other presets untouched
for (const preset of ['standard', 'minimal', 'ptc']) {
  const calls = emptyCalls()
  const { ctx } = makeCtx({ preset, services: { ptcRuntime: {} } })
  check(preset + ': out of scope', armAgent(ctx, makeAgent(calls)), 'out-of-scope')
  check(preset + ': nothing called', [calls.injected, calls.restrict], [[], []])
}

// 6. No ptcRuntime
{
  const { ctx, listeners } = makeCtx({ preset: PRESET })
  let thrown = ''
  try {
    apply(ctx)
  } catch (error) {
    thrown = error.message
  }
  check('no ptcRuntime: apply does not throw', thrown, '')
  check('no ptcRuntime: no listener registered', [...listeners.keys()], [])
  check('ptcRuntime is not a static inject entry', inject, ['agentPresets'])
}

// 7. Real 0.3.0 kernel: selects PtcToolRegistry for agent scope and leaves deployment default native.
{
  const root = new Context()
  root.provide('sessionProjections', { register: () => () => {} })
  root.plugin(SystemPrompt)
  root.plugin(ToolsService)
  root.plugin(NativeToolRegistry)
  root.plugin({
    name: 'self-check-ptc-runtime',
    apply: (ctx) => {
      ctx.provide('ptcRuntime', {
        language: 'typescript',
        programFormat: 'ts',
        retainsState: true,
        release() {},
      })
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('real kernel: root serves tools', root.get('tools') instanceof ToolsService, true)

  const scope = createScope(root, { id: 'self-check-agent' })
  const pluginCtx = {
    agentPresets: { composedPreset: () => PRESET },
    logger: { info: () => {}, warn: () => {} },
  }
  const agent = { id: 'session-real-scope', ctx: scope.ctx }

  let thrown = ''
  try {
    check('real kernel: first arm', armAgent(pluginCtx, agent), 'armed')
  } catch (error) {
    thrown = error.message
  }
  check('real kernel: arming does not throw', thrown, '')
  check('real kernel: repeat arm', armAgent(pluginCtx, agent), 'duplicate')

  const selected = await waitFor(
    () => scope.ctx.get('tools').selectRoot(scopeOf(scope.ctx)),
    (reg) => reg instanceof PtcToolRegistry,
  )
  check('real kernel: agent scope selects PtcToolRegistry', selected instanceof PtcToolRegistry, true)
  check(
    'real kernel: deployment default stays native',
    root.get('tools').selectRoot(undefined) instanceof NativeToolRegistry.NativeToolRegistry,
    true,
  )
  await scope.dispose()
}

console.log(failures === 0 ? '\nSELF-CHECK PASS' : '\nSELF-CHECK FAIL: ' + failures)
process.exit(failures === 0 ? 0 : 1)
