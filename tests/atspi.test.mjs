/**
 * Track 1 AT-SPI 2 end-to-end verification with an isolated GTK3 window.
 *
 * Assertions required by docs/HELIUM-HANDOFF.md §1.3:
 *   1. observe returns non-empty tree & elementId, and NEVER leaks password field ("SECRET_123").
 *   2. invoke triggers button callback with 0-pixel physical pointer movement (X11 QueryPointer).
 *   3. setValue writes "AT-SPI 中文测试" without modifying the system clipboard.
 *   4. selectText selects a substring in Gtk.Entry.
 *   5. After a second observe, invoking with the old snapshotId throws STALE_SNAPSHOT.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { AtspiClient } from '../src/lib/atspi-client.js'
import { readClipboard, writeClipboard } from '../src/lib/clipboard.js'
import * as x11Backend from '../src/lib/x11.js'

const GTK_SCRIPT = `
import gi, json
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

win = Gtk.Window(title="DSH_CUA_ATSPI_TEST")
win.set_default_size(400, 220)
win.set_position(Gtk.WindowPosition.CENTER)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
box.set_margin_top(16)
box.set_margin_bottom(16)
box.set_margin_start(16)
box.set_margin_end(16)
win.add(box)

btn = Gtk.Button(label="ATSPI_ACTION_BTN")
click_count = 0
def on_click(_w):
    global click_count
    click_count += 1
    print(json.dumps({"event": "clicked", "count": click_count}), flush=True)
btn.connect("clicked", on_click)
box.pack_start(btn, False, False, 0)

entry = Gtk.Entry()
entry.set_name("normal_entry")
entry.set_text("initial")
def on_changed(_w):
    print(json.dumps({"event": "text", "value": entry.get_text()}), flush=True)
def on_notify_sel(_w, _param):
    bounds = entry.get_selection_bounds()
    if bounds and len(bounds) == 2:
        s, e = bounds
        if s != e:
            print(json.dumps({"event": "selection", "start": s, "end": e, "text": entry.get_text()[s:e]}), flush=True)
entry.connect("changed", on_changed)
entry.connect("notify::selection-bound", on_notify_sel)
entry.connect("notify::cursor-position", on_notify_sel)
box.pack_start(entry, False, False, 0)

pw = Gtk.Entry()
pw.set_name("secret_password_entry")
pw.set_visibility(False)
pw.set_text("SECRET_123")
box.pack_start(pw, False, False, 0)

win.connect("destroy", Gtk.main_quit)
win.show_all()

import os
def emit_ready():
    win.present()
    xid = win.get_window().get_xid()
    print(json.dumps({"event": "ready", "pid": os.getpid(), "xid": xid}), flush=True)
    return False

GLib.timeout_add(350, emit_ready)
Gtk.main()
`

async function queryRootPointer() {
  const { X, root } = await x11Backend.connect()
  return new Promise((resolve, reject) => {
    X.QueryPointer(root, (error, info) => {
      if (error) {
        reject(error)
        return true
      }
      resolve({ rootX: info.rootX, rootY: info.rootY })
    })
  })
}

function findElementId(tree, pattern) {
  for (const line of tree.split('\n')) {
    if (pattern.test(line)) {
      const m = line.match(/\[(e\d+)\]/)
      if (m) return m[1]
    }
  }
  return null
}

test('Track 1 AT-SPI 2 daemon & client: redact password, zero-pointer invoke, setValue, selectText, stale snapshot', async () => {
  const client = new AtspiClient({ timeoutMs: 5000 })
  const available = await client.isAvailable()
  assert.equal(available, true, 'AT-SPI 2 must be available in this session')

  const originalClip = await readClipboard()
  const sentinelClip = 'DSH_ATSPI_CLIP_SENTINEL_999'
  await writeClipboard(sentinelClip)

  const gtkEnv = { ...process.env, NO_AT_BRIDGE: '0', GTK_MODULES: 'gail:atk-bridge' }
  const gtk = spawn('python3', ['-c', GTK_SCRIPT], { stdio: ['ignore', 'pipe', 'pipe'], env: gtkEnv })
  const events = []
  let gtkBuf = ''
  let readyInfo = null

  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('GTK AT-SPI test window timed out')), 8000)
    gtk.stdout.setEncoding('utf8')
    gtk.stdout.on('data', (chunk) => {
      gtkBuf += chunk
      let idx = gtkBuf.indexOf('\n')
      while (idx >= 0) {
        const line = gtkBuf.slice(0, idx).trim()
        gtkBuf = gtkBuf.slice(idx + 1)
        if (line) {
          const ev = JSON.parse(line)
          events.push(ev)
          if (ev.event === 'ready') {
            clearTimeout(timer)
            readyInfo = ev
            resolve(ev)
          }
        }
        idx = gtkBuf.indexOf('\n')
      }
    })
    gtk.once('exit', (code) => {
      clearTimeout(timer)
      if (!readyInfo) reject(new Error(`GTK window exited with code ${code}`))
    })
  })

  try {
    const info = await readyPromise
    // Give AT-SPI registry a brief moment to register the new GTK window
    await new Promise((r) => setTimeout(r, 250))

    // 1. observe returns non-empty tree & elementId, and NEVER leaks SECRET_123
    const obs1 = await client.observe({
      appKey: 'atspi-test-app',
      window: { pid: info.pid, title: 'DSH_CUA_ATSPI_TEST', windowId: info.xid },
      maxElements: 200,
      maxDepth: 10,
      details: true,
    })
    assert.ok(obs1.snapshotId, 'observe must return snapshotId')
    assert.ok(obs1.tree.length > 0, 'observe must return non-empty tree')
    assert.ok(obs1.elementCount >= 3, 'observe must find multiple elements')
    assert.equal(obs1.tree.includes('SECRET_123'), false, 'Password field MUST be redacted from AT-SPI tree')
    assert.equal(obs1.tree.includes('(password') || obs1.tree.includes(', password'), true, 'Password node must be labeled with password state')
    assert.equal(client.hasSnapshot(obs1.snapshotId), true)

    const btnId = findElementId(obs1.tree, /push_button.*ATSPI_ACTION_BTN|button.*ATSPI_ACTION_BTN/i)
    assert.ok(btnId, `Could not find button element in tree:\n${obs1.tree}`)

    const entryId = findElementId(obs1.tree, /text.*text="initial"|entry.*initial/i)
    assert.ok(entryId, `Could not find normal entry element in tree:\n${obs1.tree}`)

    // 2. invoke triggers button callback with 0px physical pointer movement
    const ptrBefore = await queryRootPointer()
    const inv = await client.invoke(obs1.snapshotId, btnId)
    const ptrAfter = await queryRootPointer()
    assert.equal(inv.dispatched, true, 'invoke must dispatch button action')
    assert.equal(ptrAfter.rootX, ptrBefore.rootX, 'Physical pointer X must NOT move during AT-SPI invoke')
    assert.equal(ptrAfter.rootY, ptrBefore.rootY, 'Physical pointer Y must NOT move during AT-SPI invoke')
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(events.some((e) => e.event === 'clicked' && e.count >= 1), 'GTK button callback must fire')

    // elementHover must also report accessibility route and zero pointer movement
    const hov = await client.elementHover(obs1.snapshotId, btnId)
    assert.equal(hov.hoverRoute, 'accessibility')
    assert.equal(hov.systemPointerMoved, false)

    // 3. setValue writes "AT-SPI 中文测试" without modifying clipboard
    const sv = await client.setValue(obs1.snapshotId, entryId, 'AT-SPI 中文测试')
    assert.equal(sv.dispatched, true, 'setValue must succeed on Gtk.Entry')
    await new Promise((r) => setTimeout(r, 150))
    const textEvents = events.filter((e) => e.event === 'text')
    assert.ok(textEvents.some((e) => e.value === 'AT-SPI 中文测试'), `Expected entry text "AT-SPI 中文测试", got ${JSON.stringify(textEvents)}`)
    const clipAfter = await readClipboard()
    assert.equal(clipAfter, sentinelClip, 'AT-SPI setValue must NOT touch system clipboard')

    // 4. selectText selects substring "中文测试"
    const st = await client.selectText(obs1.snapshotId, entryId, { text: '中文测试', selectionType: 'text' })
    assert.equal(st.dispatched, true, 'selectText must succeed')
    await new Promise((r) => setTimeout(r, 150))
    const selEvents = events.filter((e) => e.event === 'selection')
    assert.ok(selEvents.some((e) => e.text === '中文测试'), `Expected selected text "中文测试", got ${JSON.stringify(selEvents)}`)

    // 5. Second observe invalidates previous snapshotId -> STALE_SNAPSHOT
    const obs2 = await client.observe({
      appKey: 'atspi-test-app',
      window: { pid: info.pid, title: 'DSH_CUA_ATSPI_TEST', windowId: info.xid },
    })
    assert.notEqual(obs2.snapshotId, obs1.snapshotId)
    assert.equal(client.hasSnapshot(obs1.snapshotId), false)
    assert.equal(client.hasSnapshot(obs2.snapshotId), true)

    await assert.rejects(
      () => client.invoke(obs1.snapshotId, btnId),
      (err) => err.code === 'STALE_SNAPSHOT',
    )
  } finally {
    await client.close()
    x11Backend.close()
    gtk.kill('SIGTERM')
    if (originalClip !== null) {
      await writeClipboard(originalClip).catch(() => {})
    }
  }
})
