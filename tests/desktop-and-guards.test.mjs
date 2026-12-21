/**
 * Track 3 verification: desktop-apps, app-icons, session-guard, clipboard race protection, and x11 fixes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { listInstalledApps, findApps, resolveInstalledApp } from '../src/lib/desktop-apps.js'
import { getWindowIcon, getIconForDesktopEntry, getIconsByPaths } from '../src/lib/app-icons.js'
import { isSessionLocked, assertSessionUnlocked } from '../src/lib/session-guard.js'
import { readClipboard, writeClipboard, pasteViaClipboard } from '../src/lib/clipboard.js'
import * as x11Backend from '../src/lib/x11.js'

const DATA_URI_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/

test('desktop-apps: listInstalledApps, findApps (running + installed), and resolveInstalledApp', async () => {
  const installed = await listInstalledApps({ forceRefresh: true })
  assert.ok(installed.length > 0, 'Expected at least one installed .desktop app on this system')

  const sample = installed[0]
  const fakeRunning = [
    { windowId: 999001, appName: 'DSH_FAKE_RUNNING_APP', title: 'Fake Window', pid: 424242 },
  ]
  const results = await findApps('', fakeRunning, 50)
  assert.ok(results.some((r) => r.isRunning === true && r.pid === 424242), 'findApps must include running window')
  assert.ok(results.some((r) => r.isRunning === false && r.id === sample.id), 'findApps must include non-running desktop app')

  const resolved = await resolveInstalledApp(sample.displayName)
  assert.ok(resolved, `resolveInstalledApp should resolve ${sample.displayName}`)
  assert.equal(resolved.appHandle, `launch:${sample.id}`)
  assert.equal(resolved.running, false)
  assert.equal(resolved.authorization.persistable, true)
  assert.match(resolved.authorization.id, /^[a-f0-9]{64}$/)
})

test('app-icons: getWindowIcon and getIconsByPaths return valid ApplicationIcon PNG data URIs', async () => {
  // Test getWindowIcon with a synthetic 16x16 RGBA mock backend
  const w = 16
  const h = 16
  const rgba = Buffer.alloc(w * h * 4, 0xff)
  const mockBackend = {
    async getWindowIconRGBA() {
      return { width: w, height: h, rgba }
    },
  }
  const winIcon = await getWindowIcon(1234, mockBackend)
  assert.ok(winIcon, 'getWindowIcon should return a PNG data URI')
  assert.ok(winIcon.length <= 65_536)
  assert.match(winIcon, DATA_URI_RE)

  // Test getIconsByPaths against real installed desktop apps
  const installed = await listInstalledApps()
  const paths = installed.slice(0, 20).map((e) => e.desktopFile)
  const map = await getIconsByPaths(paths)
  const uris = Object.values(map)
  assert.ok(uris.length >= 1, 'Expected at least one resolved PNG icon from installed desktop apps')
  for (const uri of uris) {
    assert.ok(uri.length <= 65_536)
    assert.match(uri, DATA_URI_RE)
  }

  // Also test getIconForDesktopEntry directly on an entry with a resolved icon
  const firstEntry = installed.find((e) => map[e.desktopFile])
  const entryUri = await getIconForDesktopEntry(firstEntry)
  assert.ok(entryUri)
  assert.match(entryUri, DATA_URI_RE)
})

test('session-guard: isSessionLocked returns false on unlocked desktop', async () => {
  const locked = await isSessionLocked()
  assert.equal(locked, false, `Expected unlocked desktop session, got ${String(locked)}`)
  await assert.doesNotReject(() => assertSessionUnlocked())
})

test('clipboard: pasteViaClipboard preserves external clipboard overwrite (race protection)', async () => {
  const original = await readClipboard()
  const initialClip = 'INITIAL_CLIP_BEFORE_PASTE'
  const externalClip = 'EXTERNAL_USER_COPIED_VALUE'
  await writeClipboard(initialClip)

  try {
    const fakeBackend = {
      async ensureOnTop() {},
      async pressKey() {
        // Simulate another app/user overwriting clipboard during paste
        await writeClipboard(externalClip)
      },
    }
    await pasteViaClipboard(12345, 'TEMP_PASTE_PAYLOAD', fakeBackend, { settleMs: 60 })
    const after = await readClipboard()
    assert.equal(after, externalClip, 'Must NOT overwrite external clipboard change when restoring')
  } finally {
    if (original !== null) {
      await writeClipboard(original).catch(() => {})
    }
  }
})

test('x11: releaseAllHeldKeys clears held keycodes and scrollButtonsForDelta matches guidance.js:39', async () => {
  // Direction mapping unit test (positive reveals above/left)
  assert.deepEqual(x11Backend.scrollButtonsForDelta(0, 2), [4, 4])
  assert.deepEqual(x11Backend.scrollButtonsForDelta(0, -3), [5, 5, 5])
  assert.deepEqual(x11Backend.scrollButtonsForDelta(1, 0), [6])
  assert.deepEqual(x11Backend.scrollButtonsForDelta(-2, 0), [7, 7])
  assert.deepEqual(x11Backend.scrollButtonsForDelta(0, 0), [])

  // Held key tracking test
  try {
    await x11Backend.sendKeyEvent('shift', 'down')
    const released = await x11Backend.releaseAllHeldKeys()
    assert.equal(released, 1, 'Expected 1 held shift keycode to be released')
    const releasedAgain = await x11Backend.releaseAllHeldKeys()
    assert.equal(releasedAgain, 0, 'Held keycode set must be empty after releaseAllHeldKeys()')
  } finally {
    x11Backend.close()
  }
})
