/**
 * Track 2 standalone verification: real headless Chrome/Edge over native WebSocket CDP.
 *
 * Verifies:
 *   - PID -> --remote-debugging-port auto-discovery + title tab matching
 *   - Zero physical pointer movement (verified via X11 QueryPointer before & after)
 *   - Screenshot PNG IHDR + DPR coordinate mapping
 *   - Chinese/multiline typeText without touching system clipboard
 *   - Official scroll direction (positive deltaLinesY reveals content above)
 *   - AX tree observation with <input type="password"> redaction
 *   - Element invoke / setValue / selectText / hover (hoverRoute: "accessibility")
 *   - STALE_SNAPSHOT enforcement and graceful null fallback when no debug port exists
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { waitReady } from '../src/lib/cdp.js'
import { CdpBridge, findDebugPortForPid, matchTargetByTitle } from '../src/lib/cdp-bridge.js'
import { readClipboard, writeClipboard } from '../src/lib/clipboard.js'
import * as x11 from '../src/lib/x11.js'

function pickBrowserBin() {
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium']) {
    if (existsSync(bin)) return bin
  }
  return null
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

async function queryPhysicalPointer() {
  const { X, root } = await x11.connect()
  return new Promise((resolve, reject) => {
    X.QueryPointer(root, (err, res) => (err ? reject(err) : resolve({ x: res.rootX, y: res.rootY })))
  })
}

const TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>CDP_TEST_PAGE</title>
  <style>
    body { margin: 0; padding: 20px; font-family: sans-serif; height: 2400px; }
    #btn { width: 180px; height: 48px; font-size: 16px; }
    #area { display: block; margin-top: 12px; width: 320px; height: 70px; }
    #name { display: block; margin-top: 12px; width: 320px; height: 32px; }
    #pw { display: block; margin-top: 12px; width: 320px; height: 32px; }
  </style>
</head>
<body>
  <h1 id="status">COUNT:0</h1>
  <button id="btn" type="button">Submit Action</button>
  <textarea id="area" aria-label="Notes Box"></textarea>
  <input id="name" type="text" aria-label="Name Input" value="" />
  <input id="pw" type="password" aria-label="Secret Password" value="TOP_SECRET_999" />
  <script>
    let count = 0;
    window.__hovered = false;
    const btn = document.getElementById('btn');
    btn.addEventListener('click', () => {
      count += 1;
      document.getElementById('status').textContent = 'COUNT:' + count;
    });
    btn.addEventListener('mousemove', () => { window.__hovered = true; });
  </script>
</body>
</html>`

test('matchTargetByTitle strips browser suffixes and matches accurately', () => {
  const targets = [
    { id: '1', title: 'Blank Page' },
    { id: '2', title: 'CDP_TEST_PAGE' },
  ]
  assert.equal(matchTargetByTitle(targets, 'CDP_TEST_PAGE - Google Chrome')?.id, '2')
  assert.equal(matchTargetByTitle(targets, 'CDP_TEST_PAGE — Microsoft Edge')?.id, '2')
  assert.equal(matchTargetByTitle(targets, 'Nonexistent Window'), null)
})

test('Track 2 CDP zero-pointer E2E: discovery, screenshot, Chinese input, scroll, AX redaction & actions', async () => {
  const bin = pickBrowserBin()
  assert.ok(bin, 'Expected google-chrome or microsoft-edge installed on host')

  const port = await getFreePort()
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-cua-cdp-test-'))
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(TEST_HTML)}`
  const proc = spawn(
    bin,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=900,700',
      dataUrl,
    ],
    { stdio: 'ignore' },
  )

  const originalClip = await readClipboard()
  const clipSentinel = 'CDP_CLIPBOARD_MUST_STAY_UNTOUCHED'
  await writeClipboard(clipSentinel)

  const bridge = new CdpBridge({ ports: [port] })
  try {
    await waitReady(port, 15_000)

    // 1. Auto-discover port from /proc/<pid>/cmdline and resolve session
    const discoveredPort = await findDebugPortForPid(proc.pid)
    assert.equal(discoveredPort, port)

    const session = await bridge.resolveForWindow({
      windowId: 777001,
      pid: proc.pid,
      appName: 'Google-chrome',
      title: 'CDP_TEST_PAGE - Google Chrome',
      bounds: { x: 0, y: 0, width: 900, height: 700 },
    })
    assert.ok(session, 'resolveForWindow must attach to the matching Chrome tab')

    // Wait for page script ready
    await session.client.evaluate('document.readyState')

    // Record physical X11 mouse position BEFORE all CDP operations
    const ptrBefore = await queryPhysicalPointer()

    // 2. Screenshot PNG contract & DPR mapping
    const shot = await session.screenshot()
    assert.equal(shot.mimeType, 'image/png')
    assert.equal(shot.coordinateSpace, 'window-pixels')
    const png = Buffer.from(shot.data, 'base64')
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.readUInt32BE(16), shot.pixelWidth)
    assert.equal(png.readUInt32BE(20), shot.pixelHeight)

    // 3. Coordinate click on button (converted back via scaleX/scaleY)
    const btnCss = await session.client.evaluate(`(() => {
      const r = document.getElementById('btn').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    const clickRes = await session.click(btnCss.x / session.scaleX, btnCss.y / session.scaleY)
    assert.equal(clickRes.dispatched, true)
    assert.equal(clickRes.foregroundChanged, false)
    assert.equal(clickRes.visual.channel, 'cdp')
    assert.equal(clickRes.visual.changed, true)
    assert.equal(await session.client.evaluate("document.getElementById('status').textContent"), 'COUNT:1')

    // 4. Zero-pointer mouseMove
    const hoverRes = await session.mouseMove(btnCss.x / session.scaleX, btnCss.y / session.scaleY)
    assert.equal(hoverRes.hoverRoute, 'accessibility')
    assert.equal(hoverRes.systemPointerMoved, false)
    assert.equal(await session.client.evaluate('window.__hovered'), true)

    // 5. Chinese + multiline typeText without touching system clipboard
    await session.client.evaluate("document.getElementById('area').focus()")
    const typeRes = await session.typeText('CDP 中文测试 123\n第二行')
    assert.equal(typeRes.dispatched, true)
    assert.equal(
      await session.client.evaluate("document.getElementById('area').value"),
      'CDP 中文测试 123\n第二行',
    )
    assert.equal(await readClipboard(), clipSentinel, 'CDP typeText must NEVER overwrite system clipboard')

    // 6. Scroll direction contract: positive deltaLinesY reveals content ABOVE (decreases scrollY)
    await session.client.evaluate('window.scrollTo(0, 600)')
    const yStart = await session.client.evaluate('window.scrollY')
    assert.ok(yStart >= 500)
    await session.scroll(200, 200, 0, 3)
    const yAfterUp = await session.client.evaluate('window.scrollY')
    assert.ok(yAfterUp < yStart, `positive deltaLinesY must scroll up (reveal above): before=${yStart}, after=${yAfterUp}`)
    await session.scroll(200, 200, 0, -4)
    const yAfterDown = await session.client.evaluate('window.scrollY')
    assert.ok(yAfterDown > yAfterUp, `negative deltaLinesY must scroll down (reveal below): before=${yAfterUp}, after=${yAfterDown}`)

    // 7. Accessibility tree observation + password redaction + element actions + STALE_SNAPSHOT
    const obs = await session.observe({ details: true, maxElements: 200, maxDepth: 15 })
    assert.ok(obs.snapshotId.startsWith('cdp-snap-'))
    assert.ok(obs.tree.includes('Submit Action'), `tree should include button: ${obs.tree}`)
    assert.equal(obs.tree.includes('TOP_SECRET_999'), false, 'Password value MUST be redacted from AX tree')
    assert.equal(obs.tree.includes('Secret Password'), false, 'Password label/name MUST be redacted from AX tree')
    assert.match(obs.tree, /\([^)]*\bpassword\b[^)]*\)/, 'Password node should be flagged as password')

    // Find button & name input IDs from tree
    const btnMatch = obs.tree.match(/\[(cdp:e\d+)\] button "Submit Action"/)
    const nameMatch = obs.tree.match(/\[(cdp:e\d+)\] textbox "Name Input"/)
    assert.ok(btnMatch, `button id not found in tree:\n${obs.tree}`)
    assert.ok(nameMatch, `name input id not found in tree:\n${obs.tree}`)
    const btnId = btnMatch[1]
    const nameId = nameMatch[1]

    assert.ok(session.listActions(obs.snapshotId, btnId).includes('click'))
    const invRes = await session.invokeElement(obs.snapshotId, btnId)
    assert.equal(invRes.dispatched, true)
    assert.equal(await session.client.evaluate("document.getElementById('status').textContent"), 'COUNT:2')

    const setRes = await session.setElementValue(obs.snapshotId, nameId, '语义赋值中文')
    assert.equal(setRes.dispatched, true)
    assert.equal(await session.client.evaluate("document.getElementById('name').value"), '语义赋值中文')

    const selRes = await session.selectElementText(obs.snapshotId, nameId, { text: '赋值', selectionType: 'text' })
    assert.equal(selRes.dispatched, true)
    const selRange = await session.client.evaluate("({ s: document.getElementById('name').selectionStart, e: document.getElementById('name').selectionEnd })")
    assert.deepEqual(selRange, { s: 2, e: 4 })

    const elHoverRes = await session.elementHover(obs.snapshotId, btnId)
    assert.equal(elHoverRes.hoverRoute, 'accessibility')
    assert.equal(elHoverRes.systemPointerMoved, false)

    // Snapshot invalidation check
    const obs2 = await session.observe({ details: false })
    assert.notEqual(obs2.snapshotId, obs.snapshotId)
    await assert.rejects(
      () => session.invokeElement(obs.snapshotId, btnId),
      (err) => err?.code === 'STALE_SNAPSHOT',
    )

    // Verify physical mouse pointer NEVER moved during any CDP operation!
    const ptrAfter = await queryPhysicalPointer()
    assert.deepEqual(ptrAfter, ptrBefore, 'Physical mouse pointer MUST NOT move during CDP operations')

    // 8. Graceful null fallback for non-browser / closed-port windows
    const noCdp = await bridge.resolveForWindow({ windowId: 999999, pid: process.pid, appName: 'Gnome-terminal', title: 'Terminal' })
    assert.equal(noCdp, null)
  } finally {
    await bridge.close()
    x11.close()
    try { proc.kill('SIGTERM') } catch {}
    await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    if (originalClip !== null) {
      await writeClipboard(originalClip).catch(() => {})
    }
  }
})
