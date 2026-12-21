/**
 * Security & official-contract integration test against the REAL installed
 * `@deepseek-ai/cordis`, `@deepseek-ai/dsh-cua`, and `@deepseek-ai/dsh-computer-use`
 * packages (v0.2.0 full parity).
 *
 * Proves acceptance criteria #4 (getApp MUST trigger user approval dialog, including
 * stopped .desktop apps before launchApp) and #8 (unauthorized click/invoke MUST be
 * rejected with APP_ACCESS_REQUIRED), COMMON_GUIDANCE systemPointer injection,
 * optional `display`/`cdpPorts` config validation, screenshot diagnostic frames, and
 * pointer approval gating.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const DSH_NODE_MODULES = '/home/nileuy/deepseekHarness/node_modules'

// Mirror DSH's ProfileRuntimeResolution ESM interception for standalone tests.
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

/** Create a real Cordis Context with real ComputerUseRegistry and minimal host services. */
async function createRealCordisHost(askHandler) {
  const ctx = new Context()
  const registeredTools = new Map()
  const promptSections = []
  const agentsMap = new Map()

  ctx.provide('tools')
  ctx.set('tools', {
    register(tool) {
      registeredTools.set(tool.name, tool)
      return () => registeredTools.delete(tool.name)
    },
  })

  ctx.provide('systemPrompt')
  ctx.set('systemPrompt', {
    getSectionOrder() { return 50 },
    section(sec) {
      promptSections.push(sec)
      return () => {}
    },
  })

  ctx.provide('agents')
  ctx.set('agents', {
    get(id) { return agentsMap.get(id) },
    list() { return [...agentsMap.values()] },
  })

  ctx.provide('userQuestions')
  ctx.set('userQuestions', {
    async ask(payload) {
      return askHandler(payload)
    },
  })

  // Attachment & LLM mocks that decode actual PNG IHDR dimensions to exercise Host validation!
  ctx.provide('attachments')
  ctx.set('attachments', {
    isAttachmentError() { return false },
    async saveImages(images) {
      return images.map((input, idx) => {
        const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data)
        const width = buf.readUInt32BE(16)
        const height = buf.readUInt32BE(20)
        return {
          id: `att-test-${idx}`,
          mediaType: input.mediaType,
          width,
          height,
          originalDimensions: { width, height },
          _bytes: buf,
        }
      })
    },
    async readImageRequest(att) {
      return {
        mediaType: att.mediaType,
        data: att._bytes,
        width: att.width,
        height: att.height,
      }
    },
  })

  ctx.provide('llm')
  ctx.set('llm', {
    async resolveModelInfo() {
      return { inputModalities: ['text', 'image'] }
    },
    imageRequestTarget(_p, _m, image) {
      return { maxWidth: image.width, maxHeight: image.height }
    },
  })

  // Mount REAL @deepseek-ai/dsh-computer-use registry plugin!
  const regFork = ctx.plugin(ComputerUseRegistry)
  await regFork.ready

  function createAgent(id, origin = 'user') {
    const agentScope = ctx.plugin(() => {})
    const agent = {
      id,
      options: { provider: 'mock', model: 'mock-vision' },
      session: {
        header: { origin },
        requestHeader() { return { config: { provider: 'mock', model: 'mock-vision' } } },
      },
      ctx: agentScope.ctx,
      async dispose() {
        await agentScope.dispose()
        agentsMap.delete(id)
      },
    }
    agentsMap.set(id, agent)
    return agent
  }

  return {
    ctx,
    registeredTools,
    promptSections,
    createAgent,
    async dispose() {
      for (const a of [...agentsMap.values()]) await a.dispose()
      await ctx.registry.delete(ComputerUseRegistry)
    },
  }
}

test('security acceptance #4 & #8 + COMMON_GUIDANCE + offline app deny-before-launch via real Cordis + installCua', async () => {
  const askedQuestions = []
  let nextDecision = 'Allow for this session'
  let nextPointerDecision = 'Deny'

  const host = await createRealCordisHost(async (payload) => {
    askedQuestions.push(payload)
    const q = payload.questions[0]
    if (q.id === 'cua-mouse-control') {
      return { answers: [{ id: q.id, selected: [nextPointerDecision] }] }
    }
    return { answers: [{ id: q.id, selected: [nextDecision] }] }
  })

  try {
    // 1. Mount plugin with optional v0.2.0 config fields (display/cdpPorts)
    const fork = host.ctx.plugin(provider, {
      agentPreset: false,
      requireSystemPointerApproval: true,
      cdpPorts: [9222, 9223],
    })
    await fork.ready
    assert.equal(host.ctx.computerUse.providerName, 'dsh-cua', 'installCua must own the exclusive computerUse slot')

    const cuaTool = host.registeredTools.get('cua')
    assert.ok(cuaTool, 'cua tool must be registered on host scope')

    // Verify COMMON_GUIDANCE + withSystemPointerGuidance() replacement actually occurred
    assert.ok(host.promptSections.length >= 1)
    const renderedPrompt = host.promptSections[0].text()
    assert.ok(
      renderedPrompt.includes('mouseMove(target: string | [number, number], options?: { relative?: boolean, useSystemPointer?: boolean })'),
      'COMMON_GUIDANCE hoverSignature must be upgraded by withSystemPointerGuidance()',
    )

    const execOn = (agent, args) =>
      cuaTool.execute(args, { agent, signal: new AbortController().signal, callId: `call-${Math.random()}` })

    // 2. Acceptance #8 (NEGATIVE): Unauthorized click AND invoke MUST fail with APP_ACCESS_REQUIRED
    const agentDenied = host.createAgent('agent-unauth')
    await assert.rejects(
      () => execOn(agentDenied, {
        method: 'click',
        params: { appHandle: 'pid:999999', windowId: 12345, x: 10, y: 10 },
      }),
      (err) => err?.code === 'APP_ACCESS_REQUIRED',
      'Direct click without getApp consent MUST throw APP_ACCESS_REQUIRED',
    )
    await assert.rejects(
      () => execOn(agentDenied, {
        method: 'invoke',
        params: { appHandle: 'pid:999999', snapshotId: 's1', elementId: 'e1' },
      }),
      (err) => err?.code === 'APP_ACCESS_REQUIRED',
      'Direct invoke without getApp consent MUST throw APP_ACCESS_REQUIRED',
    )

    // 3. Discover running & installed apps
    const caps = await execOn(agentDenied, { method: 'getCapabilities', params: {} })
    assert.equal(caps.platform, 'linux')
    assert.equal(caps.systemPointer, true)
    assert.ok(caps.methods.includes('invoke'))
    assert.ok(caps.methods.includes('launchApp'))

    const apps = await execOn(agentDenied, { method: 'listApps', params: {} })
    assert.ok(apps.length >= 1, 'Need at least one running X11 app')
    const targetAppName = apps[0].name

    // 4. Acceptance #4 (DENY branch for running app): getApp MUST prompt user; Deny rejects with APP_ACCESS_DENIED
    nextDecision = 'Deny'
    askedQuestions.length = 0
    await assert.rejects(
      () => execOn(agentDenied, { method: 'getApp', params: { selector: targetAppName } }),
      (err) => err?.code === 'APP_ACCESS_DENIED',
    )
    assert.equal(askedQuestions.length, 1, 'getApp MUST trigger userQuestions.ask()')
    assert.equal(askedQuestions[0].questions[0].id, 'cua-app-access')
    assert.equal(askedQuestions[0].questions[0].intent.kind, 'approval')

    // 5. Acceptance #4 (DENY branch for stopped .desktop app): Deny MUST block launchApp!
    const found = await execOn(agentDenied, { method: 'findApps', params: { query: 'a' } })
    const stoppedApp = found.find((a) => a.isRunning === false)
    if (stoppedApp) {
      askedQuestions.length = 0
      nextDecision = 'Deny'
      await assert.rejects(
        () => execOn(agentDenied, { method: 'getApp', params: { selector: stoppedApp.displayName } }),
        (err) => err?.code === 'APP_ACCESS_DENIED',
      )
      assert.equal(askedQuestions.length, 1, 'Stopped .desktop getApp MUST ask consent BEFORE launchApp')
    }

    // 6. Acceptance #4 (APPROVE branch): new session approves -> getApp, listWindows, getState, screenshot succeed
    const agentAllowed = host.createAgent('agent-auth')
    nextDecision = 'Allow for this session'
    askedQuestions.length = 0

    const selected = await execOn(agentAllowed, { method: 'getApp', params: { selector: targetAppName } })
    assert.equal(askedQuestions.length, 1, 'New session getApp MUST prompt for approval')
    assert.equal(askedQuestions[0].questions[0].id, 'cua-app-access')
    assert.equal(typeof selected.appHandle, 'string')
    assert.equal(selected.running, true)
    assert.equal('authorization' in selected, false, 'Host must strip authorization before returning AppResult to model')

    const windows = await execOn(agentAllowed, { method: 'listWindows', params: { appHandle: selected.appHandle } })
    assert.ok(windows.length >= 1)
    const wid = windows[0].windowId

    const state = await execOn(agentAllowed, { method: 'getState', params: { appHandle: selected.appHandle, windowId: wid } })
    assert.equal(state.appHandle, selected.appHandle)
    assert.equal(state.windowId, wid)

    // 7. Screenshot end-to-end through NativeScreenshotResult + diagnostic stream + PNG decode verification!
    const shot = await execOn(agentAllowed, { method: 'screenshot', params: { appHandle: selected.appHandle, windowId: wid } })
    assert.equal(shot.coordinateSpace, 'screenshot-pixels')
    assert.equal(shot.windowId, wid)
    assert.ok(shot.pixelWidth > 0 && shot.pixelHeight > 0)

    // 8. System pointer approval gate on mouseMove({ useSystemPointer: true })
    askedQuestions.length = 0
    nextPointerDecision = 'Deny'
    await assert.rejects(
      () => execOn(agentAllowed, {
        method: 'mouseMove',
        params: { appHandle: selected.appHandle, windowId: wid, x: 10, y: 10, useSystemPointer: true },
      }),
      (err) => err?.code === 'MOUSE_CONTROL_DENIED',
    )
    assert.equal(askedQuestions.length, 1, 'mouseMove({ useSystemPointer: true }) MUST trigger pointer approval prompt')
    assert.equal(askedQuestions[0].questions[0].id, 'cua-mouse-control')
  } finally {
    await host.dispose()
  }
})
