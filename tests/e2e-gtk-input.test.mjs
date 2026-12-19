/**
 * End-to-end real X11 input verification using an isolated temporary GTK3 window.
 *
 * Proves acceptance criteria:
 *   #6: click produces real UI effect AND visual.changed === true
 *   #7: typeText("中文测试 123") enters exact UTF-8 text without garbling AND restores previous clipboard
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readClipboard, writeClipboard } from '../src/lib/clipboard.js'

const here = dirname(fileURLToPath(import.meta.url))
const HELPER_PATH = join(here, '..', 'src', 'helper.mjs')

const GTK_APP_SCRIPT = `
import gi, sys, json
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

win = Gtk.Window(title="DSH_CUA_E2E_TARGET")
win.set_decorated(False)
win.set_default_size(420, 260)
win.set_position(Gtk.WindowPosition.CENTER)
win.set_keep_above(True)

css = Gtk.CssProvider()
css.load_from_data(b"""
.banner-idle { background-color: #1e293b; color: #f8fafc; font-size: 20px; padding: 12px; }
.banner-clicked { background-color: #16a34a; color: #ffffff; font-size: 20px; padding: 12px; }
""")
Gtk.StyleContext.add_provider_for_screen(win.get_screen(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=16)
box.set_margin_top(20)
box.set_margin_bottom(20)
box.set_margin_start(20)
box.set_margin_end(20)
win.add(box)

label = Gtk.Label(label="STATE:IDLE")
label.get_style_context().add_class("banner-idle")
box.pack_start(label, False, False, 0)

btn = Gtk.Button(label="CLICK_ME_BUTTON")
btn.set_size_request(360, 64)
click_count = 0
def on_click(_w):
    global click_count
    click_count += 1
    label.set_text(f"STATE:CLICKED_{click_count}")
    ctx = label.get_style_context()
    ctx.remove_class("banner-idle")
    ctx.add_class("banner-clicked")
    print(json.dumps({"event": "clicked", "count": click_count}), flush=True)
btn.connect("clicked", on_click)
box.pack_start(btn, False, False, 0)

entry = Gtk.Entry()
entry.set_size_request(360, 48)
def on_changed(_w):
    print(json.dumps({"event": "text", "value": entry.get_text()}), flush=True)
entry.connect("changed", on_changed)
box.pack_start(entry, False, False, 0)

win.connect("destroy", Gtk.main_quit)
win.show_all()

def emit_ready():
    win.present()
    xid = win.get_window().get_xid()
    scale = win.get_scale_factor()
    ba = btn.get_allocation()
    bx, by = btn.translate_coordinates(win, ba.width // 2, ba.height // 2)
    ea = entry.get_allocation()
    ex, ey = entry.translate_coordinates(win, ea.width // 2, ea.height // 2)
    print(json.dumps({
        "event": "ready",
        "xid": xid,
        "scale": scale,
        "btn": {"x": bx * scale, "y": by * scale},
        "entry": {"x": ex * scale, "y": ey * scale},
    }), flush=True)
    return False

GLib.timeout_add(300, emit_ready)
Gtk.main()
`

function startHelper() {
  const child = spawn(process.execPath, [HELPER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx = buf.indexOf('\n')
    while (idx >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (line.trim()) {
        const msg = JSON.parse(line)
        const w = pending.get(msg.id)
        if (w) {
          pending.delete(msg.id)
          w.resolve(msg)
        }
      }
      idx = buf.indexOf('\n')
    }
  })
  let seq = 0
  return {
    request(method, params = {}) {
      const id = `e2e-${++seq}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Timeout on ${method}`))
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
    async close() {
      const done = new Promise((resolve) => child.once('exit', resolve))
      child.stdin.end()
      await done
    },
  }
}

test('E2E GTK3 window: click (#6 with visual diff) & Chinese typeText (#7 + clipboard restore)', async () => {
  const originalClip = await readClipboard()
  const sentinelClip = 'DSH_CUA_CLIPBOARD_SENTINEL_2026'
  await writeClipboard(sentinelClip)

  const gtk = spawn('python3', ['-c', GTK_APP_SCRIPT], { stdio: ['ignore', 'pipe', 'pipe'] })
  const events = []
  let readyInfo = null
  let gtkBuf = ''
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('GTK test window did not become ready')), 8000)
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
      if (!readyInfo) reject(new Error(`GTK window exited prematurely with code ${code}`))
    })
  })

  const helper = startHelper()
  try {
    const info = await readyPromise

    // Select window via getApp
    const appResp = await helper.request('getApp', { selector: 'DSH_CUA_E2E_TARGET' })
    assert.ok(appResp.result, `getApp failed: ${JSON.stringify(appResp)}`)
    const appHandle = appResp.result.appHandle

    // Screenshot first so captureOffsets is populated
    const shotResp = await helper.request('screenshot', { appHandle, windowId: info.xid })
    assert.ok(shotResp.result, `screenshot failed: ${JSON.stringify(shotResp)}`)

    // #6: Click the button and verify both GTK callback AND visual.changed === true
    const clickResp = await helper.request('click', {
      appHandle,
      windowId: info.xid,
      x: info.btn.x,
      y: info.btn.y,
    })
    assert.ok(clickResp.result, `click failed: ${JSON.stringify(clickResp)}`)
    assert.equal(clickResp.result.dispatched, true)
    assert.equal(clickResp.result.visual.verified, true)
    assert.equal(clickResp.result.visual.changed, true, `expected visual change after click, got ${JSON.stringify(clickResp.result.visual)}`)
    assert.ok(events.some((e) => e.event === 'clicked' && e.count >= 1), 'GTK button must receive real click event')

    // Focus the Gtk.Entry
    const focusEntry = await helper.request('click', {
      appHandle,
      windowId: info.xid,
      x: info.entry.x,
      y: info.entry.y,
    })
    assert.equal(focusEntry.result?.dispatched, true)

    // #7: Type Chinese + ASCII text via typeText("中文测试 123")
    const typeResp = await helper.request('typeText', {
      appHandle,
      windowId: info.xid,
      text: '中文测试 123',
    })
    assert.ok(typeResp.result, `typeText failed: ${JSON.stringify(typeResp)}`)
    assert.equal(typeResp.result.dispatched, true)
    assert.equal(typeResp.result.visual.verified, true)
    assert.equal(typeResp.result.visual.changed, true, `expected visual change after typing Chinese, got ${JSON.stringify(typeResp.result.visual)}`)

    const textEvents = events.filter((e) => e.event === 'text')
    assert.ok(textEvents.length >= 1, 'GTK entry must receive text event')
    assert.equal(textEvents[textEvents.length - 1].value, '中文测试 123')

    // Clipboard must be restored to previous sentinel value
    const restoredClip = await readClipboard()
    assert.equal(restoredClip, sentinelClip, 'Previous clipboard content must be restored after Unicode typeText')

    // Verify ASCII fast-path appends cleanly via XTEST without touching clipboard
    const asciiResp = await helper.request('typeText', {
      appHandle,
      windowId: info.xid,
      text: ' ok',
    })
    assert.equal(asciiResp.result?.dispatched, true)
    const afterAscii = events.filter((e) => e.event === 'text')
    assert.equal(afterAscii[afterAscii.length - 1].value, '中文测试 123 ok')
  } finally {
    await helper.close()
    gtk.kill('SIGTERM')
    if (originalClip !== null) {
      await writeClipboard(originalClip).catch(() => {})
    }
  }
})
