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
  const diagnostics = []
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
        if (msg.type === 'diagnostic') {
          diagnostics.push(msg)
        } else {
          const waiter = pending.get(msg.id)
          if (waiter) {
            pending.delete(msg.id)
            waiter.resolve(msg)
          }
        }
      }
      idx = buffer.indexOf('\n')
    }
  })

  let seq = 0
  return {
    diagnostics,
    request(method, params = {}) {
      const id = `req-${++seq}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Helper request ${method} (${id}) timed out`))
        }, 12_000)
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

test('helper v0.2.0 NDJSON protocol, contracts, screenshot diagnostics, stale snapshots, and cancel', async () => {
  const helper = startHelper()
  try {
    // 1. getCapabilities
    const capsResp = await helper.request('getCapabilities', {})
    assert.ok(capsResp.result, `expected result, got ${JSON.stringify(capsResp)}`)
    assert.equal(capsResp.result.platform, 'linux')
    assert.equal(capsResp.result.systemPointer, true)
    assert.equal(capsResp.result.browser, false)
    assert.deepEqual(capsResp.result.keyboard, ['window'])
    assert.equal(capsResp.result.sessionLocked, false)
    for (const m of ['getApp', 'launchApp', 'getState', 'listActions', 'invoke', 'performAction', 'setValue', 'selectText', 'applicationIcons']) {
      assert.ok(capsResp.result.methods.includes(m), `methods must advertise ${m}`)
    }

    // 2. listApps -> AppsResult ({ pid, name })
    const appsResp = await helper.request('listApps', {})
    assert.ok(Array.isArray(appsResp.result) && appsResp.result.length >= 1)
    const firstApp = appsResp.result[0]
    assert.equal(typeof firstApp.pid, 'number')
    assert.ok(firstApp.pid > 0)
    assert.equal(typeof firstApp.name, 'string')
    assert.equal('displayName' in firstApp, false, 'listApps must match AppsResult, not FoundAppsResult')

    // 3. findApps -> FoundAppsResult (running + installed .desktop entries)
    const foundResp = await helper.request('findApps', { query: firstApp.name.slice(0, 3), maxAppMatches: 10 })
    assert.ok(Array.isArray(foundResp.result) && foundResp.result.length >= 1)
    for (const entry of foundResp.result) {
      assert.equal(typeof entry.id, 'string')
      assert.equal(typeof entry.displayName, 'string')
      assert.ok(entry.path.length > 0)
      assert.equal(typeof entry.isRunning, 'boolean')
      if (entry.isRunning) {
        assert.equal(typeof entry.pid, 'number')
        assert.ok(entry.pid > 0)
      }
    }

    // 4. getApp -> AppResult + ApplicationAuthorizationResult (+ optional valid ApplicationIcon)
    const appResp = await helper.request('getApp', { selector: firstApp.name })
    assert.ok(appResp.result, `getApp failed: ${JSON.stringify(appResp)}`)
    assert.equal(typeof appResp.result.appHandle, 'string')
    assert.equal(appResp.result.running, true)
    assert.ok(appResp.result.authorization, 'getApp MUST include authorization')
    assert.match(appResp.result.authorization.id, /^[a-f0-9]{64}$/)
    assert.equal(typeof appResp.result.authorization.name, 'string')
    assert.equal(typeof appResp.result.authorization.persistable, 'boolean')
    if (appResp.result.applicationIcon !== undefined) {
      assert.match(appResp.result.applicationIcon, /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/)
      assert.ok(appResp.result.applicationIcon.length <= 65_536)
    }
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
    assert.equal(typeof stateResp.result.tree, 'string')
    assert.equal(typeof stateResp.result.truncated, 'boolean')
    assert.ok(Array.isArray(stateResp.result.windows) && stateResp.result.windows.length >= 1)

    // 7. screenshot -> NativeScreenshotResult + diagnostic stream frames
    helper.diagnostics.length = 0
    const shotResp = await helper.request('screenshot', { appHandle, windowId: win.windowId })
    assert.ok(shotResp.result, `screenshot failed: ${JSON.stringify(shotResp)}`)
    assert.ok(helper.diagnostics.length >= 2, 'screenshot must emit start and done diagnostic frames')
    assert.equal(helper.diagnostics[0].stage, 'capture.start')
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

    // 8. Coordinate mouseMove on non-CDP X11 window without useSystemPointer: true must refuse
    const hoverResp = await helper.request('mouseMove', { appHandle, windowId: win.windowId, x: 10, y: 10 })
    assert.equal(hoverResp.error?.code, 'HOVER_REQUIRES_SYSTEM_POINTER')

    // 9. Element-level methods with stale/forged snapshotId MUST return STALE_SNAPSHOT
    for (const [m, extra] of [
      ['listActions', { elementId: 'e1' }],
      ['invoke', { elementId: 'e1' }],
      ['performAction', { elementId: 'e1', action: 'click' }],
      ['setValue', { elementId: 'e1', value: 'x' }],
      ['selectText', { elementId: 'e1', text: 'x' }],
    ]) {
      const resp = await helper.request(m, { appHandle, snapshotId: 'forged-stale-snap', ...extra })
      assert.equal(resp.error?.code, 'STALE_SNAPSHOT', `${m} must return STALE_SNAPSHOT for unknown snapshotId`)
    }

    // 10. launchApp with unknown handle returns APP_NOT_FOUND
    const badLaunch = await helper.request('launchApp', { appHandle: 'launch:nonexistent-app-xyz' })
    assert.equal(badLaunch.error?.code, 'APP_NOT_FOUND')

    // 11. Unknown method returns UNKNOWN_METHOD and keeps connection alive
    const unknownResp = await helper.request('nonExistentMethod', {})
    assert.equal(unknownResp.error?.code, 'UNKNOWN_METHOD')
    const aliveResp = await helper.request('permissionStatus', {})
    assert.equal(aliveResp.result?.screenRecording, true)

    // 12. Cancel acknowledgement + releaseHeldKeys cleanup
    const cancelResp = await helper.sendCancel('cancel-test-id')
    assert.deepEqual(cancelResp.result, { cancelled: true })
    const relResp = await helper.request('releaseHeldKeys', {})
    assert.deepEqual(relResp.result, { released: true })
  } finally {
    await helper.close()
  }
})

test('helper v0.2.0 routes AT-SPI 2 getState -> invoke -> setValue -> elementHover -> STALE_SNAPSHOT through helper.mjs', async () => {
  const py = `
import gi, json
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

win = Gtk.Window(title="HELPER_ATSPI_INTEGRATION")
win.set_default_size(360, 220)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
win.add(box)
btn = Gtk.Button(label="HELPER_INVOKE_BTN")
btn.connect("clicked", lambda _w: print(json.dumps({"event": "clicked"}), flush=True))
box.pack_start(btn, False, False, 0)
entry = Gtk.Entry()
entry.get_accessible().set_name("HELPER_TEXT_INPUT")
entry.connect("changed", lambda _w: print(json.dumps({"event": "text", "value": entry.get_text()}), flush=True))
box.pack_start(entry, False, False, 0)
win.show_all()
GLib.timeout_add(350, lambda: (print(json.dumps({"event": "ready", "xid": win.get_window().get_xid()}), flush=True), False)[1])
Gtk.main()
`
  const gtk = spawn('python3', ['-c', py], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_AT_BRIDGE: '0', GTK_MODULES: 'gail:atk-bridge' },
  })
  const events = []
  let buf = ''
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('GTK window timed out')), 8000)
    gtk.stdout.setEncoding('utf8')
    gtk.stdout.on('data', (chunk) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          const ev = JSON.parse(line)
          events.push(ev)
          if (ev.event === 'ready') {
            clearTimeout(timer)
            resolve(ev)
          }
        }
        idx = buf.indexOf('\n')
      }
    })
  })

  const helper = startHelper()
  try {
    const info = await ready
    const appResp = await helper.request('getApp', { selector: 'HELPER_ATSPI_INTEGRATION' })
    assert.ok(appResp.result, `getApp failed: ${JSON.stringify(appResp)}`)
    const appHandle = appResp.result.appHandle

    const st = await helper.request('getState', { appHandle, windowId: info.xid, details: true })
    assert.ok(st.result?.tree.includes('HELPER_INVOKE_BTN'), `expected AT-SPI tree with button, got:\n${st.result?.tree}`)
    const btnMatch = st.result.tree.match(/\[(e\d+)\][^\n]*HELPER_INVOKE_BTN/)
    const inputMatch = st.result.tree.match(/\[(e\d+)\][^\n]*HELPER_TEXT_INPUT/)
    assert.ok(btnMatch, `button elementId not found in tree:\n${st.result.tree}`)
    assert.ok(inputMatch, `input elementId not found in tree:\n${st.result.tree}`)

    const snapId = st.result.snapshotId
    const inv = await helper.request('invoke', { appHandle, snapshotId: snapId, elementId: btnMatch[1] })
    assert.equal(inv.result?.dispatched, true)
    assert.equal(inv.result?.foregroundChanged, false)

    const sv = await helper.request('setValue', { appHandle, snapshotId: snapId, elementId: inputMatch[1], value: '合流中文输入' })
    assert.equal(sv.result?.dispatched, true)

    const hov = await helper.request('mouseMove', { appHandle, snapshotId: snapId, elementId: btnMatch[1] })
    assert.equal(hov.result?.hoverRoute, 'accessibility')
    assert.equal(hov.result?.systemPointerMoved, false)

    // Re-reading getState invalidates old snapshotId
    const st2 = await helper.request('getState', { appHandle, windowId: info.xid })
    assert.notEqual(st2.result.snapshotId, snapId)
    const stale = await helper.request('invoke', { appHandle, snapshotId: snapId, elementId: btnMatch[1] })
    assert.equal(stale.error?.code, 'STALE_SNAPSHOT')

    await new Promise((r) => setTimeout(r, 120))
    assert.ok(events.some((e) => e.event === 'clicked'), 'GTK button must receive AT-SPI click')
    assert.ok(events.some((e) => e.event === 'text' && e.value === '合流中文输入'), 'GTK entry must receive AT-SPI Chinese setValue')
  } finally {
    await helper.close()
    try { gtk.kill('SIGTERM') } catch {}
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
