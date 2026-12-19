#!/usr/bin/env node
/**
 * Linux CUA native helper — the `helperPath` executable spawned by
 * `@deepseek-ai/dsh-cua` via `src/index.js`.
 *
 * Wire protocol (owned by @deepseek-ai/dsh-cua):
 *   stdin  : one JSON object per line  { id, method, params }
 *   stdout : one JSON object per line  { id, result } | { id, error: { code, message } }
 *   cancel : { type: "cancel", id }    — acknowledged immediately with { id, result: { cancelled: true } }
 *
 * Desktop observation and input go directly over X11 (GetImage + XTEST) via
 * `src/lib/x11.js`, with `xclip` clipboard handshaking for non-ASCII / Unicode
 * input and `src/lib/verify.js` RGBA diffing after input actions.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import * as x11 from './lib/x11.js'
import { pasteViaClipboard } from './lib/clipboard.js'
import { diffRGBA } from './lib/verify.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const VISUAL_VERIFY_DELAY_MS = 120
const VISUAL_DIFF_THRESHOLD = 8
const VISUAL_CHANGE_MIN_RATIO = 0.0005

/** Methods advertised in getCapabilities and implemented by this helper. */
export const SUPPORTED_METHODS = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getState',
  'activate',
  'show',
  'screenshot',
  'click',
  'mouseMove',
  'drag',
  'scroll',
  'pressKey',
  'sendKeyEvent',
  'typeText',
  'paste',
  'permissionStatus',
]

/** Stable machine-readable refusals understood by the Host. */
class HelperError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'HelperError'
  }
}

/** Selected app handles issued in this helper session: appHandle -> { pid, appName, windowId }. */
const handleTable = new Map()

/** Last captured screenshot geometry per windowId so clipped offscreen offsets stay aligned. */
const captureOffsets = new Map()

/** Request IDs already cancelled so late replies are never emitted twice. */
const cancelledIds = new Set()

async function readExecutablePath(pid) {
  if (!pid || pid <= 0) return undefined
  try {
    const resolved = await readlink(`/proc/${pid}/exe`)
    // Linux marks deleted binaries with " (deleted)"; strip only when non-empty.
    return resolved && resolved.length > 0 ? resolved : undefined
  } catch {
    return undefined
  }
}

function toPublicWindow(win) {
  return {
    windowId: win.windowId,
    appName: win.appName,
    title: win.title,
    bounds: win.bounds,
    isOnScreen: win.isOnScreen,
    onCurrentSpace: win.onCurrentSpace,
  }
}

function parseAppHandle(appHandle) {
  if (typeof appHandle !== 'string' || appHandle.trim() === '') {
    throw new HelperError('INVALID_ARGUMENT', 'Expected a non-empty appHandle')
  }
  const cached = handleTable.get(appHandle)
  if (cached) return cached
  if (appHandle.startsWith('pid:')) {
    const pid = Number(appHandle.slice(4))
    if (Number.isInteger(pid) && pid > 0) return { pid, appName: null, windowId: null }
  }
  if (appHandle.startsWith('window:')) {
    const wid = Number(appHandle.slice(7))
    if (Number.isInteger(wid) && wid > 0) return { pid: null, appName: null, windowId: wid }
  }
  throw new HelperError('APP_NOT_FOUND', `Unknown appHandle ${JSON.stringify(appHandle)}; call getApp first`)
}

function belongsToApp(win, appRef) {
  if (appRef.pid !== null && win.pid !== null) return win.pid === appRef.pid
  if (appRef.windowId !== null && win.windowId === appRef.windowId) return true
  if (appRef.appName !== null && win.appName === appRef.appName) return true
  return false
}

async function listAppWindows(appHandle) {
  const appRef = parseAppHandle(appHandle)
  const all = await x11.listWindows()
  return all.filter((win) => belongsToApp(win, appRef))
}

async function resolveTargetWindow(params, { requireExplicit = false } = {}) {
  if (params.windowId !== undefined && params.windowId !== null) {
    const wid = Number(params.windowId)
    if (!Number.isInteger(wid) || wid <= 0) {
      throw new HelperError('INVALID_ARGUMENT', `Invalid windowId ${JSON.stringify(params.windowId)}`)
    }
    const info = await x11.windowInfo(wid)
    if (!info) {
      throw new HelperError('WINDOW_GONE', `Window ${wid} no longer exists; list windows again`)
    }
    if (params.appHandle !== undefined) {
      const appRef = parseAppHandle(params.appHandle)
      if (!belongsToApp(info, appRef)) {
        throw new HelperError('WINDOW_MISMATCH', `Window ${wid} does not belong to ${params.appHandle}`)
      }
    }
    return info
  }
  if (requireExplicit) {
    throw new HelperError('INVALID_ARGUMENT', 'windowId is required for this operation')
  }
  if (params.appHandle === undefined) {
    throw new HelperError('INVALID_ARGUMENT', 'Either appHandle or windowId is required')
  }
  const windows = await listAppWindows(params.appHandle)
  if (windows.length === 0) {
    throw new HelperError('WINDOW_GONE', `No visible windows remain for ${params.appHandle}`)
  }
  const focused = await x11.focusedWindowId()
  return windows.find((win) => win.windowId === focused) ?? windows[0]
}

/**
 * Convert incoming window-local coordinates (from Host CuaCoordinates or direct relative test calls)
 * into raw X11 window-local coordinates, accounting for any off-screen crop offset from the latest screenshot.
 */
function toWindowLocalPoint(win, x, y, relative = false) {
  const cached = captureOffsets.get(win.windowId)
  const refW = cached?.width ?? win.bounds.width
  const refH = cached?.height ?? win.bounds.height
  const offsetX = cached?.offsetX ?? 0
  const offsetY = cached?.offsetY ?? 0
  const localX = relative === true ? (Number(x) / 1000) * refW : Number(x)
  const localY = relative === true ? (Number(y) / 1000) * refH : Number(y)
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) {
    throw new HelperError('INVALID_ARGUMENT', 'Coordinates must be finite numbers')
  }
  return {
    x: Math.round(localX + offsetX),
    y: Math.round(localY + offsetY),
  }
}

function mouseButtonNumber(name) {
  if (name === 'right') return 3
  if (name === 'middle') return 2
  return 1
}

function buildCombo(modifiers, key) {
  const mods = Array.isArray(modifiers) ? modifiers.filter(Boolean) : []
  return mods.length > 0 ? `${mods.join('+')}+${key}` : String(key)
}

function isPurePrintableAscii(text) {
  return /^[\x20-\x7e]*$/.test(text)
}

/**
 * Execute an input action wrapped in before/after RGBA pixel capture so the model
 * sees whether the window visibly reacted rather than getting a blind success.
 */
async function withVisualVerify(wid, actionFn) {
  let before = null
  try {
    before = await x11.captureRaw(wid)
  } catch {
    before = null
  }

  const outcome = await actionFn()

  if (!before) {
    return {
      dispatched: true,
      ...(outcome ?? {}),
      visual: {
        changed: null,
        ratio: null,
        verified: false,
        warning: '动作前截图基准不可用，无法判定画面是否变化，请截图核查',
      },
    }
  }

  await sleep(VISUAL_VERIFY_DELAY_MS)

  let after = null
  try {
    after = await x11.captureRaw(wid)
  } catch {
    return {
      dispatched: true,
      ...(outcome ?? {}),
      visual: {
        changed: true,
        ratio: 1,
        verified: true,
        note: '动作后目标窗口已关闭或离开可见区域',
      },
    }
  }

  const diff = diffRGBA(before.rgba, after.rgba, VISUAL_DIFF_THRESHOLD)
  const ratio = diff?.ratio ?? 0
  const changed = diff?.incomparable === true || ratio >= VISUAL_CHANGE_MIN_RATIO
  return {
    dispatched: true,
    ...(outcome ?? {}),
    visual: {
      changed,
      ratio: Number(ratio.toFixed(6)),
      verified: true,
      ...(changed ? {} : { warning: '画面未变化，操作可能未生效，请截图核查目标窗口与坐标' }),
    },
  }
}

const handlers = {
  async getCapabilities() {
    x11.assertX11Environment()
    const screen = await x11.screenSize()
    return {
      platform: 'linux',
      permissions: { accessibility: true, screenRecording: true },
      appLevelAccessibility: false,
      systemPointer: true,
      keyboard: ['window'],
      sessionLocked: false,
      methods: SUPPORTED_METHODS,
      coordinateSpace: 'screenshot-pixels',
      browser: false,
      screen,
    }
  },

  /** AppsResult: Array<{ pid: number, name: string, bundleId?: string }> */
  async listApps() {
    const windows = await x11.listWindows()
    const byPid = new Map()
    for (const win of windows) {
      if (win.pid === null || win.pid <= 0) continue
      if (!byPid.has(win.pid)) {
        byPid.set(win.pid, { pid: win.pid, name: win.appName })
      }
    }
    return [...byPid.values()]
  },

  /** FoundAppsResult: Array<{ id, displayName, path, isRunning: true, pid }> */
  async findApps(params) {
    const query = String(params.query ?? '').trim().toLowerCase()
    const limit = Number.isInteger(params.maxAppMatches) && params.maxAppMatches > 0 ? params.maxAppMatches : 20
    const windows = await x11.listWindows()
    const byPid = new Map()
    for (const win of windows) {
      if (win.pid === null || win.pid <= 0) continue
      if (!byPid.has(win.pid)) {
        const exePath = await readExecutablePath(win.pid)
        byPid.set(win.pid, {
          id: String(win.pid),
          displayName: win.appName,
          path: exePath || win.appName,
          isRunning: true,
          pid: win.pid,
          titles: [win.title],
        })
      } else {
        byPid.get(win.pid).titles.push(win.title)
      }
    }
    const matches = []
    for (const item of byPid.values()) {
      const hay = [item.displayName, item.path, ...item.titles].join('\n').toLowerCase()
      if (query === '' || hay.includes(query)) {
        const { titles: _titles, ...publicEntry } = item
        matches.push(publicEntry)
        if (matches.length >= limit) break
      }
    }
    return matches
  },

  /**
   * Returns merged AppResult + { authorization: ApplicationAuthorizationResult }.
   * Host parses both schemas from the same object and triggers user approval via ApplicationAccess.select().
   */
  async getApp(params) {
    const selector = String(params.selector ?? '').trim()
    if (!selector) {
      throw new HelperError('INVALID_ARGUMENT', 'selector must be a non-empty string')
    }
    const windows = await x11.listWindows()
    const lower = selector.toLowerCase()
    const asInt = /^\d+$/.test(selector) ? Number(selector) : null

    let matched = null
    if (asInt !== null) {
      matched = windows.find((w) => w.windowId === asInt) ?? windows.find((w) => w.pid === asInt) ?? null
    }
    if (!matched) {
      matched =
        windows.find((w) => w.appName.toLowerCase() === lower) ??
        windows.find((w) => w.title.toLowerCase() === lower) ??
        null
    }
    if (!matched) {
      const withExe = await Promise.all(windows.map(async (w) => ({
        win: w,
        exe: await readExecutablePath(w.pid),
      })))
      const found =
        withExe.find(({ exe }) => exe && basename(exe).toLowerCase() === lower) ??
        withExe.find(({ win }) => win.appName.toLowerCase().includes(lower)) ??
        withExe.find(({ win }) => win.title.toLowerCase().includes(lower)) ??
        withExe.find(({ exe }) => exe && exe.toLowerCase().includes(lower))
      matched = found?.win ?? null
    }

    if (!matched) {
      throw new HelperError('APP_NOT_FOUND', `No running X11 application/window matches ${JSON.stringify(selector)}`)
    }

    const exePath = await readExecutablePath(matched.pid)
    // Identity omits volatile PID so persistent ("Always allow") grants survive app restarts.
    const persistable = Boolean(exePath)
    const identitySeed = exePath ? `linux-exe:${exePath}` : `linux-app:${matched.appName}`
    const id = createHash('sha256').update(identitySeed).digest('hex')
    const appHandle = matched.pid ? `pid:${matched.pid}` : `window:${matched.windowId}`

    handleTable.set(appHandle, {
      pid: matched.pid,
      appName: matched.appName,
      windowId: matched.windowId,
    })

    return {
      appHandle,
      name: matched.appName,
      running: true,
      authorization: {
        id,
        name: matched.appName,
        ...(exePath ? { executablePath: exePath } : {}),
        persistable,
      },
    }
  },

  /** WindowsResult for the selected application. */
  async listWindows(params) {
    const windows = await listAppWindows(params.appHandle)
    return windows.map(toPublicWindow)
  },

  /** StateResult matching official schema and strict appHandle/windowId echo checks. */
  async getState(params) {
    const appHandle = params.appHandle
    const windows = await listAppWindows(appHandle)
    const requestedWindowId = params.windowId ?? null
    if (requestedWindowId !== null) {
      const exists = windows.some((w) => w.windowId === requestedWindowId)
      if (!exists) {
        const direct = await x11.windowInfo(requestedWindowId)
        if (!direct) {
          throw new HelperError('WINDOW_GONE', `Window ${requestedWindowId} no longer exists; list windows again`)
        }
        const appRef = parseAppHandle(appHandle)
        if (!belongsToApp(direct, appRef)) {
          throw new HelperError('WINDOW_MISMATCH', `Window ${requestedWindowId} does not belong to ${appHandle}`)
        }
        windows.push(direct)
      }
    }
    const focused = await x11.focusedWindowId()
    return {
      appHandle,
      windowId: requestedWindowId,
      focusedWindowId: focused,
      snapshotId: `snap-${randomUUID()}`,
      tree: '',
      windows: windows.map(toPublicWindow),
      truncated: false,
    }
  },

  async activate(params) {
    const target = await resolveTargetWindow(params)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return { dispatched: true, foregroundChanged }
  },

  async show(params) {
    const target = await resolveTargetWindow(params)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return {
      dispatched: true,
      windowId: target.windowId,
      foregroundChanged,
    }
  },

  /** NativeScreenshotResult: coordinateSpace MUST be "window-pixels" (Host converts to "screenshot-pixels"). */
  async screenshot(params) {
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const shot = await x11.screenshot(target.windowId)
    captureOffsets.set(target.windowId, {
      offsetX: shot.offsetX,
      offsetY: shot.offsetY,
      width: shot.width,
      height: shot.height,
    })
    return {
      mimeType: 'image/png',
      data: shot.png.toString('base64'),
      pixelWidth: shot.width,
      pixelHeight: shot.height,
      windowId: target.windowId,
      bounds: {
        x: shot.x,
        y: shot.y,
        width: shot.width,
        height: shot.height,
      },
      coordinateSpace: 'window-pixels',
    }
  },

  async click(params) {
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const pt = toWindowLocalPoint(target, params.x, params.y, params.relative)
    const button = mouseButtonNumber(params.mouseButton)
    const count = params.clickCount === 2 ? 2 : 1
    const modifiers = params.modifiers ?? []
    const holdMs = Number.isFinite(params.holdMs) ? Math.max(0, Math.round(params.holdMs)) : 0
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await x11.click(target.windowId, pt.x, pt.y, { button, count, modifiers, holdMs })
      return { foregroundChanged }
    })
  },

  async mouseMove(params) {
    // Never silently move the physical pointer unless Host MouseControl approved useSystemPointer: true.
    if (params.useSystemPointer !== true) {
      throw new HelperError(
        'HOVER_REQUIRES_SYSTEM_POINTER',
        'Linux X11 has no accessibility hover route; pass useSystemPointer: true to request system pointer movement.',
      )
    }
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const pt = toWindowLocalPoint(target, params.x, params.y, params.relative)
    await x11.movePointer(target.windowId, pt.x, pt.y)
    return {
      dispatched: true,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    }
  },

  async drag(params) {
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const from = toWindowLocalPoint(target, params.fromX, params.fromY, params.relative)
    const to = toWindowLocalPoint(target, params.toX, params.toY, params.relative)
    const button = mouseButtonNumber(params.mouseButton)
    const modifiers = params.modifiers ?? []
    const durationMs = Number.isFinite(params.durationMs) ? params.durationMs : 400
    const steps = Number.isFinite(params.steps) ? params.steps : 20
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await x11.drag(target.windowId, from.x, from.y, to.x, to.y, { button, modifiers, durationMs, steps })
      return { foregroundChanged }
    })
  },

  async scroll(params) {
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const pt = toWindowLocalPoint(target, params.x, params.y, params.relative)
    const dx = Math.trunc(Number(params.deltaLinesX ?? 0))
    const dy = Math.trunc(Number(params.deltaLinesY ?? 0))
    if (dx === 0 && dy === 0) {
      throw new HelperError('INVALID_ARGUMENT', 'At least one of deltaLinesX or deltaLinesY must be non-zero')
    }
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      if (dy !== 0) {
        await x11.scroll(target.windowId, pt.x, pt.y, { notches: Math.abs(dy), axis: 'v', dir: dy > 0 ? 1 : -1 })
      }
      if (dx !== 0) {
        await x11.scroll(target.windowId, pt.x, pt.y, { notches: Math.abs(dx), axis: 'h', dir: dx > 0 ? 1 : -1 })
      }
      return { foregroundChanged }
    })
  },

  async pressKey(params) {
    const target = await resolveTargetWindow(params)
    const combo = buildCombo(params.modifiers, params.key)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await x11.pressKey(combo, target.windowId)
      return { foregroundChanged }
    })
  },

  async sendKeyEvent(params) {
    const target = await resolveTargetWindow(params)
    const direction = params.direction === 'up' ? 'up' : 'down'
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    await x11.sendKeyEvent(params.key, direction, target.windowId)
    return { dispatched: true, foregroundChanged }
  },

  async typeText(params) {
    const target = await resolveTargetWindow(params)
    const text = String(params.text ?? '')
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    if (text.length === 0) {
      return {
        dispatched: true,
        foregroundChanged,
        visual: { changed: false, ratio: 0, verified: true },
      }
    }
    return withVisualVerify(target.windowId, async () => {
      if (isPurePrintableAscii(text)) {
        await x11.typeAscii(text, target.windowId)
      } else {
        await pasteViaClipboard(target.windowId, text, x11)
      }
      return { foregroundChanged }
    })
  },

  async paste(params) {
    const target = await resolveTargetWindow(params)
    const text = String(params.text ?? '')
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await pasteViaClipboard(target.windowId, text, x11, {
        maxBytes: params.maxClipboardBytes,
        readTimeoutMs: params.pasteReadTimeoutMs,
      })
      return { foregroundChanged }
    })
  },

  async selectText() {
    throw new HelperError('UNSUPPORTED', 'selectText is not supported on Linux X11; use pressKey with ctrl+a')
  },

  async setValue() {
    throw new HelperError('UNSUPPORTED', 'setValue requires an accessibility tree; focus the control and use typeText')
  },

  async getAccessibilityTree() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 provider does not expose an accessibility tree; use screenshot instead')
  },

  async listActions() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 provider does not expose accessibility actions; use click with screenshot pixels')
  },

  async performAction() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 provider does not expose accessibility actions; use click with screenshot pixels')
  },

  async invoke() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 provider does not expose accessibility actions; use click with screenshot pixels')
  },

  async launchApp() {
    throw new HelperError('UNSUPPORTED', 'launchApp is not implemented on the Linux X11 provider; launch the application first')
  },

  async permissionStatus() {
    x11.assertX11Environment()
    return { accessibility: true, screenRecording: true }
  },

  async requestPermission() {
    x11.assertX11Environment()
    return { accessibility: true, screenRecording: true }
  },

  async openPermissionSettings() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 has no system privacy dialog for computer use permissions')
  },

  async applicationIcons() {
    return {}
  },
}

/** Reply on stdout with exactly one NDJSON line. */
function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

/** Execute one request and answer it unless already cancelled; never throw past this boundary. */
async function dispatch(message) {
  const { id, method, params } = message
  if (cancelledIds.has(id)) {
    cancelledIds.delete(id)
    return
  }
  const handler = handlers[method]
  if (handler === undefined) {
    send({ id, error: { code: 'UNKNOWN_METHOD', message: `Unknown method ${JSON.stringify(method)}` } })
    return
  }
  try {
    const result = await handler(params ?? {})
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id)
      return
    }
    send({ id, result })
  } catch (error) {
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id)
      return
    }
    const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'HELPER_FAILED'
    send({ id, error: { code, message: error?.message ?? String(error) } })
  }
}

let buffer = ''
/** Requests are answered sequentially so one slow capture cannot reorder replies. */
let tail = Promise.resolve()

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (line.trim() !== '') {
      let message
      try {
        message = JSON.parse(line)
      } catch (error) {
        send({ id: 'parse', error: { code: 'BAD_FRAME', message: error.message } })
        newline = buffer.indexOf('\n')
        continue
      }
      if (message && message.type === 'cancel') {
        // Acknowledge cancel immediately so Host graceMs timer does not kill the connection.
        cancelledIds.add(message.id)
        send({ id: message.id, result: { cancelled: true } })
      } else {
        tail = tail.then(() => dispatch(message)).catch(() => {})
      }
    }
    newline = buffer.indexOf('\n')
  }
})

// The Host closes stdin to retire this helper; let in-flight work answer before closing X11 and exiting.
process.stdin.on('end', () => {
  tail.finally(() => {
    x11.close()
    process.exit(0)
  })
})
