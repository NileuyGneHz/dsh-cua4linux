/**
 * Activation regression: every name in `export const inject` MUST be a service
 * that the real Cordis registry can actually provide.
 *
 * Background (2026-12-18): the plugin shipped with `logger` in its inject list.
 * `ctx.logger` is a built-in callable on Context (`ctx.logger(name)`), NOT a
 * service registered via `ctx.reflect.provide()`, so `ctx.get('logger')` stays
 * `undefined` forever. Cordis therefore parked the plugin permanently at
 * `pending (waiting for service: logger)` and the `cua` tool never registered —
 * while every unit test still passed, because the tests hand-provided a fake
 * `logger` service that the real composition never supplies.
 *
 * This test reproduces the REAL composition (no hand-provided `logger`) so the
 * same regression fails loudly instead of silently disabling computer use.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const DSH_NODE_MODULES = '/home/nileuy/deepseekHarness/node_modules'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-cua') {
      return {
        shortCircuit: true,
        url: pathToFileURL(`${DSH_NODE_MODULES}/@deepseek-ai/dsh-cua/lib/index.js`).href,
      }
    }
    if (specifier === '@deepseek-ai/dsh-cua/guidance') {
      return {
        shortCircuit: true,
        url: pathToFileURL(`${DSH_NODE_MODULES}/@deepseek-ai/dsh-cua/lib/guidance.js`).href,
      }
    }
    if (specifier === '@deepseek-ai/schemastery') {
      return {
        shortCircuit: true,
        url: pathToFileURL(`${DSH_NODE_MODULES}/@deepseek-ai/schemastery/lib/index.mjs`).href,
      }
    }
    return nextResolve(specifier, context)
  },
})

const { Context } = await import(
  pathToFileURL(`${DSH_NODE_MODULES}/@deepseek-ai/cordis/lib/index.js`).href
)
const { ComputerUseRegistry } = await import(
  pathToFileURL(`${DSH_NODE_MODULES}/@deepseek-ai/dsh-computer-use/lib/index.js`).href
)
const provider = await import('../src/index.js')

/** Build the minimal host that mirrors a real DSH composition — no fake `logger`. */
async function createRealisticHost() {
  const ctx = new Context()
  const tools = new Map()

  for (const [name, value] of [
    ['tools', { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } }],
    ['systemPrompt', { getSectionOrder() { return 50 }, section() { return () => {} } }],
    ['agents', { get() { return undefined }, list() { return [] } }],
    ['userQuestions', { async ask(payload) {
      return { answers: [{ id: payload.questions[0].id, selected: ['Allow for this session'] }] }
    } }],
    ['attachments', { isAttachmentError() { return false }, async saveImages(images) { return images } }],
    ['llm', { async resolveModelInfo() { return { inputModalities: ['text'] } }, imageRequestTarget() { return {} } }],
  ]) {
    ctx.provide(name)
    ctx.set(name, value)
  }

  const registryFork = ctx.plugin(ComputerUseRegistry)
  await registryFork.ready
  for (let i = 0; i < 50 && ctx.get('computerUse') === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  return { ctx, tools }
}

test('every injected service is resolvable — no phantom `logger` dependency', async () => {
  // Guard #1 (static): `logger` must not appear in inject at all.
  assert.ok(
    !provider.inject.includes('logger'),
    'inject must not list `logger`: ctx.logger is a built-in callable, not a provided service, '
      + 'so listing it parks the plugin at "waiting for service: logger" forever',
  )

  const { ctx, tools } = await createRealisticHost()
  try {
    // Guard #2 (dynamic): the plugin must actually activate and register `cua`.
    const fork = ctx.plugin(provider, { agentPreset: false, requireSystemPointerApproval: true })
    await new Promise((resolve) => setTimeout(resolve, 1200))

    const missing = Object.keys(fork.fiber?.inject ?? {}).filter((name) => ctx.get(name) === undefined)
    assert.deepEqual(missing, [], `inject services missing from the composition: ${missing.join(', ')}`)
    assert.equal(ctx.get('computerUse')?.providerName, 'dsh-cua', 'installCua must claim the computerUse slot')
    assert.ok(tools.has('cua'), 'the `cua` tool MUST be registered — a pending plugin registers nothing')

    // Guard #3 (functional): the registered tool answers a real capability call.
    const agentsMap = new Map()
    ctx.set('agents', { get: (id) => agentsMap.get(id), list: () => [...agentsMap.values()] })
    const agentScope = ctx.plugin(() => {})
    const agent = {
      id: 'agent-activation',
      options: { provider: 'mock', model: 'mock-vision' },
      session: { header: { origin: 'user' }, requestHeader() { return { config: { provider: 'mock', model: 'mock-vision' } } } },
      ctx: agentScope.ctx,
      async dispose() {},
    }
    agentsMap.set(agent.id, agent)

    const caps = await tools.get('cua').execute(
      { method: 'getCapabilities', params: {} },
      { agent, signal: new AbortController().signal, callId: 'call-activation' },
    )
    assert.equal(caps.platform, 'linux')
    assert.equal(caps.systemPointer, true)
    assert.ok(caps.methods.includes('screenshot'))
  } finally {
    try { await ctx.registry.delete(ComputerUseRegistry) } catch {}
  }
})
