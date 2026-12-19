import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { diffRGBA } from '../src/lib/verify.js'

const here = dirname(fileURLToPath(import.meta.url))
const HELPER_PATH = join(here, '..', 'src', 'helper.mjs')

function startHelper(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k]
  }
  const child = spawn(process.execPath, [HELPER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  })
  let buffer = ''
  const pending = new Map()
  const stderrLines = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => stderrLines.push(chunk))
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim()) {
        const msg = JSON.parse(line)
        const waiter = pending.get(msg.id)
        if (waiter) {
          pending.delete(msg.id)
          waiter.resolve(msg)
        }
      }
      idx = buffer.indexOf('\n')
    }
  })

  let seq = 0
  return {
    request(method, params = {}) {
      const id = `req-${++seq}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Helper request ${method} (${id}) timed out`))
        }, 10_000)
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer)
            resolve(msg)
          },
        })
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      })
    },
    sendCancel(id) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Cancel ${id} timed out`))
        }, 3000)
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer)
            resolve(msg)
          },
        })
        child.stdin.write(`${JSON.stringify({ type: 'cancel', id })}\n`)
      })
    },
    async close() {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.stdin.end()
      await exited
      return stderrLines.join('')
    },
  }
}

test('helper NDJSON protocol, contracts, screenshot IHDR, cancel, and unsupported methods', async () => {
  const helper = startHelper()
  try {
    // 1. getCapabilities
    const capsResp = await helper.request('getCapabilities', {})
    assert.ok(capsResp.result, `expected result, got ${JSON.stringify(capsResp)}`)
    assert.equal(capsResp.result.platform, 'linux')
    assert.equal(capsResp.result.systemPointer, true)
    assert.equal(capsResp.result.browser, false)
    assert.deepEqual(capsResp.result.keyboard, ['window'])
    assert.ok(Array.isArray(capsResp.result.methods) && capsResp.result.methods.includes('getApp'))

    // 2. listApps -> AppsResult ({ pid, name })
    const appsResp = await helper.request('listApps', {})
    assert.ok(Array.isArray(appsResp.result) && appsResp.result.length >= 1)
    const firstApp = appsResp.result[0]
    assert.equal(typeof firstApp.pid, 'number')
    assert.ok(firstApp.pid > 0)
    assert.equal(typeof firstApp.name, 'string')
    assert.equal('displayName' in firstApp, false, 'listApps must match AppsResult, not FoundAppsResult')

    // 3. findApps -> FoundAppsResult ({ id, displayName, path, isRunning: true, pid })
    const foundResp = await helper.request('findApps', { query: firstApp.name.slice(0, 3), maxAppMatches: 5 })
    assert.ok(Array.isArray(foundResp.result) && foundResp.result.length >= 1)
    assert.equal(foundResp.result[0].isRunning, true)
    assert.equal(typeof foundResp.result[0].id, 'string')
    assert.equal(typeof foundResp.result[0].displayName, 'string')
    assert.ok(foundResp.result[0].path.length > 0)

    // 4. getApp -> AppResult + ApplicationAuthorizationResult
    const appResp = await helper.request('getApp', { selector: firstApp.name })
    assert.ok(appResp.result, `getApp failed: ${JSON.stringify(appResp)}`)
    assert.equal(typeof appResp.result.appHandle, 'string')
    assert.equal(appResp.result.running, true)
    assert.ok(appResp.result.authorization, 'getApp MUST include authorization')
    assert.match(appResp.result.authorization.id, /^[a-f0-9]{64}$/)
    assert.equal(typeof appResp.result.authorization.name, 'string')
    assert.equal(typeof appResp.result.authorization.persistable, 'boolean')
    const appHandle = appResp.result.appHandle

    // 5. listWindows({ appHandle }) -> filtered WindowsResult
    const winsResp = await helper.request('listWindows', { appHandle })
    assert.ok(Array.isArray(winsResp.result) && winsResp.result.length >= 1)
    const win = winsResp.result[0]
    assert.equal(typeof win.windowId, 'number')
    assert.equal(typeof win.bounds.width, 'number')
    assert.equal(typeof win.bounds.height, 'number')
    assert.equal(typeof win.isOnScreen, 'boolean')

    // 6. getState({ appHandle, windowId }) -> StateResult
    const stateResp = await helper.request('getState', { appHandle, windowId: win.windowId })
    assert.ok(stateResp.result, `getState failed: ${JSON.stringify(stateResp)}`)
    assert.equal(stateResp.result.appHandle, appHandle)
    assert.equal(stateResp.result.windowId, win.windowId)
    assert.equal(typeof stateResp.result.snapshotId, 'string')
    assert.ok(stateResp.result.snapshotId.length > 0)
    assert.equal(stateResp.result.tree, '')
    assert.equal(stateResp.result.truncated, false)
    assert.ok(Array.isArray(stateResp.result.windows) && stateResp.result.windows.length >= 1)

    // 7. screenshot -> NativeScreenshotResult (coordinateSpace: "window-pixels", PNG IHDR matches)
    const shotResp = await helper.request('screenshot', { appHandle, windowId: win.windowId })
    assert.ok(shotResp.result, `screenshot failed: ${JSON.stringify(shotResp)}`)
    assert.equal(shotResp.result.mimeType, 'image/png')
    assert.equal(shotResp.result.coordinateSpace, 'window-pixels')
    assert.equal(shotResp.result.windowId, win.windowId)
    const png = Buffer.from(shotResp.result.data, 'base64')
    assert.equal(png.toString('base64'), shotResp.result.data, 'data must be canonical base64 without data: prefix')
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.readUInt32BE(16), shotResp.result.pixelWidth)
    assert.equal(png.readUInt32BE(20), shotResp.result.pixelHeight)
    assert.equal(shotResp.result.pixelWidth, shotResp.result.bounds.width)
    assert.equal(shotResp.result.pixelHeight, shotResp.result.bounds.height)

    // 8. mouseMove without useSystemPointer: true must refuse rather than silently moving pointer
    const hoverResp = await helper.request('mouseMove', { appHandle, windowId: win.windowId, x: 10, y: 10 })
    assert.equal(hoverResp.error?.code, 'HOVER_REQUIRES_SYSTEM_POINTER')

    // 9. Unsupported AX methods must return UNSUPPORTED (never fake empty success)
    for (const m of ['getAccessibilityTree', 'listActions', 'performAction', 'invoke', 'setValue', 'selectText', 'launchApp']) {
      const resp = await helper.request(m, { appHandle })
      assert.equal(resp.error?.code, 'UNSUPPORTED', `${m} must return UNSUPPORTED`)
    }

    // 10. Unknown method returns UNKNOWN_METHOD and keeps connection alive
    const unknownResp = await helper.request('nonExistentMethod', {})
    assert.equal(unknownResp.error?.code, 'UNKNOWN_METHOD')
    const aliveResp = await helper.request('permissionStatus', {})
    assert.deepEqual(aliveResp.result, { accessibility: true, screenRecording: true })

    // 11. Cancel acknowledgement
    const cancelResp = await helper.sendCancel('cancel-test-id')
    assert.deepEqual(cancelResp.result, { cancelled: true })
  } finally {
    await helper.close()
  }
})

test('environment guards: WAYLAND_UNSUPPORTED and X11_UNAVAILABLE', async () => {
  const wayland = startHelper({ XDG_SESSION_TYPE: 'wayland' })
  try {
    const resp = await wayland.request('getCapabilities', {})
    assert.equal(resp.error?.code, 'WAYLAND_UNSUPPORTED')
  } finally {
    await wayland.close()
  }

  const noDisplay = startHelper({ DISPLAY: undefined, XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: undefined })
  try {
    const resp = await noDisplay.request('getCapabilities', {})
    assert.equal(resp.error?.code, 'X11_UNAVAILABLE')
  } finally {
    await noDisplay.close()
  }
})

test('verify.js diffRGBA detects unchanged and changed RGBA frames', () => {
  const a = Buffer.alloc(10 * 10 * 4, 100)
  const same = Buffer.from(a)
  const d0 = diffRGBA(a, same, 8)
  assert.equal(d0.changed, 0)
  assert.equal(d0.ratio, 0)

  const modified = Buffer.from(a)
  modified[0] = 200
  modified[4] = 200
  const d1 = diffRGBA(a, modified, 8)
  assert.equal(d1.changed, 2)
  assert.equal(d1.ratio, 0.02)
})
