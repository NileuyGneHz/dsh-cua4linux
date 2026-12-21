#!/usr/bin/env node
/**
 * Linux CUA native helper (v0.2.0) — the `helperPath` executable spawned by
 * `@deepseek-ai/dsh-cua` via `src/index.js`.
 *
 * Wire protocol (owned by @deepseek-ai/dsh-cua):
 *   stdin      : one JSON object per line  { id, method, params }
 *   stdout     : one JSON object per line  { id, result } | { id, error: { code, message } }
 *   diagnostic : { type: "diagnostic", requestId, stage, elapsedMs, errorCode? }
 *   cancel     : { type: "cancel", id }    — acknowledged immediately with { id, result: { cancelled: true } }
 *
 * Three-tier non-intrusive routing:
 *   1. Browser CDP channel (`src/lib/cdp-bridge.js`): zero physical pointer movement, background-safe.
 *   2. AT-SPI 2 accessibility engine (`src/lib/atspi-client.js`): zero physical pointer semantic actions.
 *   3. X11 XTEST + GetImage + xclip (`src/lib/x11.js`, `src/lib/clipboard.js`, `src/lib/verify.js`): fallback.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import * as x11 from './lib/x11.js'
import { pasteViaClipboard } from './lib/clipboard.js'
import { diffRGBA } from './lib/verify.js'
import { AtspiClient } from './lib/atspi-client.js'
import { CdpBridge } from './lib/cdp-bridge.js'
import * as desktopApps from './lib/desktop-apps.js'
import { getIconForDesktopEntry, getIconsByPaths, getWindowIcon } from './lib/app-icons.js'
import { assertSessionUnlocked, isSessionLocked } from './lib/session-guard.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const VISUAL_VERIFY_DELAY_MS = 120
const VISUAL_DIFF_THRESHOLD = 8
const VISUAL_CHANGE_MIN_RATIO = 0.0005

/** Full official method surface supported on Linux X11 (v0.2.0). */
export const SUPPORTED_METHODS = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'listWindows',
  'getState',
  'activate',
  'show',
  'screenshot',
  'listActions',
  'performAction',
  'invoke',
  'setValue',
  'selectText',
  'click',
  'mouseMove',
  'drag',
  'scroll',
  'pressKey',
  'sendKeyEvent',
  'typeText',
  'paste',
  'permissionStatus',
  'applicationIcons',
]

/** Stable machine-readable refusals understood by the Host. */
class HelperError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'HelperError'
  }
}

const atspiClient = new AtspiClient({
  timeoutMs: Number(process.env.DSH_CUA_AX_TIMEOUT_MS) || 3000,
})
const cdpBridge = new CdpBridge()

/** Selected app handles issued in this helper session: appHandle -> { pid, appName, windowId }. */
const handleTable = new Map()

/** Pending launch targets from getApp(running:false): appHandle -> desktopEntry. */
const pendingLaunches = new Map()

/** Snapshot ownership: snapshotId -> { backend: 'cdp' | 'atspi' | 'none', appHandle, windowId, session? }. */
const snapshotOwners = new Map()

/** Last captured X11 screenshot geometry per windowId so clipped offscreen offsets stay aligned. */
const captureOffsets = new Map()

/** Request IDs already cancelled so late replies are never emitted twice. */
const cancelledIds = new Set()

async function readExecutablePath(pid) {
  if (!pid || pid <= 0) return undefined
  try {
    const resolved = await readlink(`/proc/${pid}/exe`)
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

/** Matches printable ASCII plus \r, \n, \t (handled natively by x11.typeAscii). */
function isAsciiWithWhitespace(text) {
  return /^[\x20-\x7e\r\n\t]*$/.test(text)
}

function registerSnapshot(snapshotId, meta) {
  // Evict older snapshots belonging to the same appHandle (official guidance.js:26).
  for (const [sid, existing] of snapshotOwners.entries()) {
    if (existing.appHandle === meta.appHandle) snapshotOwners.delete(sid)
  }
  snapshotOwners.set(snapshotId, meta)
}

function requireSnapshotOwner(params) {
  const snapshotId = params.snapshotId
  if (typeof snapshotId !== 'string' || !snapshotId) {
    throw new HelperError('STALE_SNAPSHOT', 'A valid snapshotId from getState is required')
  }
  const owner = snapshotOwners.get(snapshotId)
  if (!owner || (params.appHandle && owner.appHandle !== params.appHandle)) {
    throw new HelperError('STALE_SNAPSHOT', `Snapshot ${JSON.stringify(snapshotId)} is stale or belongs to another app; call getState again`)
  }
  if (owner.backend === 'cdp') {
    if (!owner.session?.isOpen || !owner.session.snapshots.has(snapshotId)) {
      snapshotOwners.delete(snapshotId)
      throw new HelperError('STALE_SNAPSHOT', `CDP snapshot ${JSON.stringify(snapshotId)} is no longer valid; call getState again`)
    }
    return owner
  }
  if (owner.backend === 'atspi') {
    if (!atspiClient.hasSnapshot(snapshotId)) {
      snapshotOwners.delete(snapshotId)
      throw new HelperError('STALE_SNAPSHOT', `AT-SPI snapshot ${JSON.stringify(snapshotId)} is no longer valid; call getState again`)
    }
    return owner
  }
  throw new HelperError('ELEMENT_ACTION_UNAVAILABLE', 'No accessibility tree backend backed this snapshot; capture a screenshot and use coordinates')
}

/** Emit a Host-recognized screenshot diagnostic record without interfering with reply frames. */
function emitDiagnostic(requestId, stage, startedMs, errorCode = undefined) {
  if (!requestId) return
  const payload = {
    type: 'diagnostic',
    requestId: String(requestId),
    stage,
    elapsedMs: Math.max(0, Math.round(performance.now() - startedMs)),
    ...(errorCode ? { errorCode } : {}),
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

/**
 * Execute an X11 input action wrapped in before/after RGBA pixel capture so the model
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

/** Try running an operation over CDP first; on transport drop, cleanly degrade to fallback. */
async function tryCdp(win, fn) {
  const session = await cdpBridge.resolveForWindow(win)
  if (!session) return { handled: false }
  try {
    return { handled: true, result: await fn(session) }
  } catch (error) {
    if (error?.code === 'CDP_CLOSED' || error?.code === 'CDP_UNAVAILABLE' || error?.code === 'CDP_TIMEOUT') {
      cdpBridge.sessionsByWindow.delete(win.windowId)
      await session.close().catch(() => {})
      return { handled: false }
    }
    throw error
  }
}

const handlers = {
  async getCapabilities() {
    x11.assertX11Environment()
    const [screen, locked, atspiOk] = await Promise.all([
      x11.screenSize(),
      isSessionLocked(),
      atspiClient.isAvailable().catch(() => false),
    ])
    return {
      platform: 'linux',
      permissions: { accessibility: Boolean(atspiOk), screenRecording: true },
      appLevelAccessibility: false,
      systemPointer: true,
      keyboard: ['window'],
      sessionLocked: locked,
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

  /** FoundAppsResult: running apps (isRunning: true, pid) + installed .desktop apps (isRunning: false). */
  async findApps(params) {
    const query = String(params.query ?? '').trim()
    const limit = Number.isInteger(params.maxAppMatches) && params.maxAppMatches > 0 ? params.maxAppMatches : 20
    const allWindows = await x11.listWindows()
    // FoundAppsResult requires positive pid whenever isRunning === true.
    const runningWithPid = allWindows.filter((w) => w.pid !== null && w.pid > 0)
    return desktopApps.findApps(query, runningWithPid, limit)
  },

  /**
   * Returns merged AppResult + { authorization, applicationIcon? }.
   * Supports both running X11 applications and stopped installed .desktop apps (running: false -> launchApp).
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

    if (matched) {
      const exePath = await readExecutablePath(matched.pid)
      const persistable = Boolean(exePath)
      const identitySeed = exePath ? `linux-exe:${exePath}` : `linux-app:${matched.appName}`
      const id = createHash('sha256').update(identitySeed).digest('hex')
      const appHandle = matched.pid ? `pid:${matched.pid}` : `window:${matched.windowId}`

      handleTable.set(appHandle, {
        pid: matched.pid,
        appName: matched.appName,
        windowId: matched.windowId,
      })

      const icon = await getWindowIcon(matched.windowId, x11).catch(() => undefined)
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
        ...(icon ? { applicationIcon: icon } : {}),
      }
    }

    // Fallback: look up installed .desktop applications (returns running: false; Host calls launchApp after consent).
    const installed = await desktopApps.resolveInstalledApp(selector)
    if (!installed) {
      throw new HelperError('APP_NOT_FOUND', `No running or installed Linux application matches ${JSON.stringify(selector)}`)
    }
    pendingLaunches.set(installed.appHandle, installed.desktopEntry)
    const icon = await getIconForDesktopEntry(installed.desktopEntry).catch(() => undefined)
    return {
      appHandle: installed.appHandle,
      name: installed.name,
      running: false,
      authorization: installed.authorization,
      ...(icon ? { applicationIcon: icon } : {}),
    }
  },

  /**
   * Host-only continuation invoked after user consents to a non-running getApp() match.
   * MUST echo the exact same appHandle issued by getApp (enforced by dsh-cua/lib/index.js:2014).
   */
  async launchApp(params) {
    await assertSessionUnlocked()
    const appHandle = params.appHandle
    const entry = pendingLaunches.get(appHandle)
    if (!entry) {
      throw new HelperError('APP_NOT_FOUND', `No pending launch record for ${JSON.stringify(appHandle)}`)
    }
    const launched = await desktopApps.launchDesktopApp(entry, x11, { timeoutMs: 15_000 })
    pendingLaunches.delete(appHandle)
    handleTable.set(appHandle, {
      pid: launched.pid,
      appName: launched.appName,
      windowId: launched.windowId,
    })
    return {
      appHandle,
      name: entry.displayName,
      running: true,
    }
  },

  /** WindowsResult for the selected application. */
  async listWindows(params) {
    const windows = await listAppWindows(params.appHandle)
    return windows.map(toPublicWindow)
  },

  /**
   * StateResult with real accessibility tree (CDP AX tree for debuggable browsers, AT-SPI 2 for native apps).
   */
  async getState(params) {
    await assertSessionUnlocked()
    const appHandle = params.appHandle
    const windows = await listAppWindows(appHandle)
    const requestedWindowId = params.windowId ?? null
    let targetWin = null

    if (requestedWindowId !== null) {
      targetWin = windows.find((w) => w.windowId === requestedWindowId) ?? null
      if (!targetWin) {
        const direct = await x11.windowInfo(requestedWindowId)
        if (!direct) {
          throw new HelperError('WINDOW_GONE', `Window ${requestedWindowId} no longer exists; list windows again`)
        }
        const appRef = parseAppHandle(appHandle)
        if (!belongsToApp(direct, appRef)) {
          throw new HelperError('WINDOW_MISMATCH', `Window ${requestedWindowId} does not belong to ${appHandle}`)
        }
        windows.push(direct)
        targetWin = direct
      }
    } else if (windows.length > 0) {
      const focusedId = await x11.focusedWindowId()
      targetWin = windows.find((w) => w.windowId === focusedId) ?? windows[0]
    }

    const maxElements = Number.isInteger(params.maxElements) ? params.maxElements : 2000
    const maxDepth = Number.isInteger(params.maxDepth) ? params.maxDepth : 25
    const includeMenus = params.includeMenus === true
    const details = params.details === true

    let snapshotId = `snap-${randomUUID()}`
    let tree = ''
    let truncated = false
    let backendMeta = { backend: 'none', appHandle, windowId: targetWin?.windowId ?? null }

    if (targetWin) {
      // Tier 1: CDP AX tree for Chromium/Electron windows with a debug port
      const cdpAttempt = await tryCdp(targetWin, (session) =>
        session.observe({ maxElements, maxDepth, details }),
      ).catch(() => ({ handled: false }))

      if (cdpAttempt.handled && cdpAttempt.result?.tree) {
        snapshotId = cdpAttempt.result.snapshotId
        tree = cdpAttempt.result.tree
        truncated = Boolean(cdpAttempt.result.truncated)
        const session = cdpBridge.sessionsByWindow.get(targetWin.windowId)
        backendMeta = { backend: 'cdp', appHandle, windowId: targetWin.windowId, session }
      } else if (await atspiClient.isAvailable().catch(() => false)) {
        // Tier 2: AT-SPI 2 tree for GTK/Qt/Firefox/LibreOffice/native desktop apps
        try {
          const obs = await atspiClient.observe({
            appKey: appHandle,
            window: {
              pid: targetWin.pid,
              title: targetWin.title,
              windowId: targetWin.windowId,
              appName: targetWin.appName,
              allowDescendants: true,
            },
            maxElements,
            maxDepth,
            includeMenus,
            details,
          })
          snapshotId = obs.snapshotId
          tree = obs.tree || ''
          truncated = Boolean(obs.truncated)
          backendMeta = { backend: 'atspi', appHandle, windowId: targetWin.windowId }
        } catch {
          // App may not expose AT-SPI nodes; gracefully keep tree="" so screenshot workflow still works.
        }
      }
    }

    registerSnapshot(snapshotId, backendMeta)
    const focused = await x11.focusedWindowId()
    return {
      appHandle,
      windowId: requestedWindowId,
      focusedWindowId: focused,
      snapshotId,
      tree,
      windows: windows.map(toPublicWindow),
      truncated,
    }
  },

  async listActions(params) {
    await assertSessionUnlocked()
    const owner = requireSnapshotOwner(params)
    if (owner.backend === 'cdp') {
      return owner.session.listActions(params.snapshotId, params.elementId)
    }
    return atspiClient.listActions(params.snapshotId, params.elementId)
  },

  async invoke(params) {
    await assertSessionUnlocked()
    const owner = requireSnapshotOwner(params)
    if (owner.backend === 'cdp') {
      return owner.session.invokeElement(params.snapshotId, params.elementId)
    }
    const res = await atspiClient.invoke(params.snapshotId, params.elementId)
    return { dispatched: Boolean(res?.dispatched), foregroundChanged: false }
  },

  async performAction(params) {
    await assertSessionUnlocked()
    const owner = requireSnapshotOwner(params)
    if (owner.backend === 'cdp') {
      return owner.session.performElementAction(params.snapshotId, params.elementId, params.action, params.argument)
    }
    const res = await atspiClient.performAction(params.snapshotId, params.elementId, params.action, params.argument)
    return { dispatched: Boolean(res?.dispatched), foregroundChanged: false }
  },

  async setValue(params) {
    await assertSessionUnlocked()
    const owner = requireSnapshotOwner(params)
    if (owner.backend === 'cdp') {
      return owner.session.setElementValue(params.snapshotId, params.elementId, params.value)
    }
    const res = await atspiClient.setValue(params.snapshotId, params.elementId, params.value)
    return { dispatched: Boolean(res?.dispatched), foregroundChanged: false }
  },

  async selectText(params) {
    await assertSessionUnlocked()
    const owner = requireSnapshotOwner(params)
    const opts = {
      text: params.text,
      ...(params.prefix !== undefined ? { prefix: params.prefix } : {}),
      ...(params.suffix !== undefined ? { suffix: params.suffix } : {}),
      ...(params.selectionType !== undefined ? { selectionType: params.selectionType } : {}),
    }
    if (owner.backend === 'cdp') {
      return owner.session.selectElementText(params.snapshotId, params.elementId, opts)
    }
    const res = await atspiClient.selectText(params.snapshotId, params.elementId, opts)
    return { dispatched: Boolean(res?.dispatched), foregroundChanged: false }
  },

  async activate(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return { dispatched: true, foregroundChanged }
  },

  async show(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return {
      dispatched: true,
      windowId: target.windowId,
      foregroundChanged,
    }
  },

  /** NativeScreenshotResult: CDP Page.captureScreenshot (occlusion-free) -> X11 root GetImage crop. */
  async screenshot(params, requestId) {
    await assertSessionUnlocked()
    const started = performance.now()
    emitDiagnostic(requestId, 'capture.start', started)
    try {
      const target = await resolveTargetWindow(params, { requireExplicit: true })
      const cdpAttempt = await tryCdp(target, (session) => session.screenshot(target.bounds))
      if (cdpAttempt.handled) {
        emitDiagnostic(requestId, 'capture.cdp.done', started)
        return cdpAttempt.result
      }
      const shot = await x11.screenshot(target.windowId)
      captureOffsets.set(target.windowId, {
        offsetX: shot.offsetX,
        offsetY: shot.offsetY,
        width: shot.width,
        height: shot.height,
      })
      emitDiagnostic(requestId, 'capture.x11.done', started)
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
    } catch (error) {
      emitDiagnostic(requestId, 'capture.error', started, error?.code || 'HELPER_FAILED')
      throw error
    }
  },

  async click(params) {
    await assertSessionUnlocked()
    // Element-targeted click: strictly semantic (CDP / AT-SPI), NEVER silently falls back to XTEST pointer!
    if (params.elementId !== undefined) {
      const owner = requireSnapshotOwner(params)
      const opts = {
        mouseButton: params.mouseButton ?? 'left',
        clickCount: params.clickCount ?? 1,
        modifiers: params.modifiers ?? [],
        holdMs: Number.isFinite(params.holdMs) ? Math.max(0, Math.round(params.holdMs)) : 0,
      }
      if (owner.backend === 'cdp') {
        return owner.session.elementClick(params.snapshotId, params.elementId, opts)
      }
      const res = await atspiClient.elementClick(params.snapshotId, params.elementId, opts)
      return { dispatched: Boolean(res?.dispatched), foregroundChanged: false }
    }

    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const cdpAttempt = await tryCdp(target, (session) =>
      session.click(params.x, params.y, {
        mouseButton: params.mouseButton ?? 'left',
        clickCount: params.clickCount === 2 ? 2 : 1,
        modifiers: params.modifiers ?? [],
        holdMs: Number.isFinite(params.holdMs) ? Math.max(0, Math.round(params.holdMs)) : 0,
      }),
    )
    if (cdpAttempt.handled) return cdpAttempt.result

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
    await assertSessionUnlocked()
    // 1. Element-targeted hover: zero-pointer accessibility route (CDP / AT-SPI)
    if (params.elementId !== undefined && params.useSystemPointer !== true) {
      const owner = requireSnapshotOwner(params)
      if (owner.backend === 'cdp') {
        return owner.session.elementHover(params.snapshotId, params.elementId)
      }
      const res = await atspiClient.elementHover(params.snapshotId, params.elementId)
      return {
        dispatched: Boolean(res?.dispatched),
        foregroundChanged: false,
        hoverRoute: 'accessibility',
        systemPointerMoved: false,
      }
    }

    const target = await resolveTargetWindow(params, { requireExplicit: true })
    // 2. Coordinate hover without explicit system pointer: allow CDP virtual hover; refuse X11 physical move.
    if (params.useSystemPointer !== true) {
      const cdpAttempt = await tryCdp(target, (session) => session.mouseMove(params.x, params.y))
      if (cdpAttempt.handled) return cdpAttempt.result
      throw new HelperError(
        'HOVER_REQUIRES_SYSTEM_POINTER',
        'Coordinate hover on non-CDP X11 windows requires useSystemPointer: true (or use an elementId from getState).',
      )
    }

    // 3. Explicit system pointer movement (already approved by Host MouseControl).
    const pt = toWindowLocalPoint(target, params.x, params.y, params.relative)
    await x11.movePointer(target.windowId, pt.x, pt.y)
    return {
      dispatched: true,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    }
  },

  async drag(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const durationMs = Number.isFinite(params.durationMs) ? params.durationMs : 400
    const steps = Number.isFinite(params.steps) ? params.steps : 20

    const cdpAttempt = await tryCdp(target, (session) =>
      session.drag(params.fromX, params.fromY, params.toX, params.toY, {
        mouseButton: params.mouseButton ?? 'left',
        modifiers: params.modifiers ?? [],
        durationMs,
        steps,
      }),
    )
    if (cdpAttempt.handled) return cdpAttempt.result

    const from = toWindowLocalPoint(target, params.fromX, params.fromY, params.relative)
    const to = toWindowLocalPoint(target, params.toX, params.toY, params.relative)
    const button = mouseButtonNumber(params.mouseButton)
    const modifiers = params.modifiers ?? []
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await x11.drag(target.windowId, from.x, from.y, to.x, to.y, { button, modifiers, durationMs, steps })
      return { foregroundChanged }
    })
  },

  async scroll(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params, { requireExplicit: true })
    const dx = Math.trunc(Number(params.deltaLinesX ?? 0))
    const dy = Math.trunc(Number(params.deltaLinesY ?? 0))
    if (dx === 0 && dy === 0) {
      throw new HelperError('INVALID_ARGUMENT', 'At least one of deltaLinesX or deltaLinesY must be non-zero')
    }

    const cdpAttempt = await tryCdp(target, (session) => session.scroll(params.x, params.y, dx, dy))
    if (cdpAttempt.handled) return cdpAttempt.result

    const pt = toWindowLocalPoint(target, params.x, params.y, params.relative)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      // Official contract (guidance.js:39): positive deltaLinesY reveals above, positive deltaLinesX reveals left.
      await x11.scrollLines(target.windowId, pt.x, pt.y, dx, dy)
      return { foregroundChanged }
    })
  },

  async pressKey(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const cdpAttempt = await tryCdp(target, (session) => session.pressKey(params.key, params.modifiers ?? []))
    if (cdpAttempt.handled) return cdpAttempt.result

    const combo = buildCombo(params.modifiers, params.key)
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await x11.pressKey(combo, target.windowId)
      return { foregroundChanged }
    })
  },

  async sendKeyEvent(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const direction = params.direction === 'up' ? 'up' : 'down'
    const cdpAttempt = await tryCdp(target, (session) => session.sendKeyEvent(params.key, direction))
    if (cdpAttempt.handled) return cdpAttempt.result

    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    await x11.sendKeyEvent(params.key, direction, target.windowId)
    return { dispatched: true, foregroundChanged }
  },

  /** Host-only cleanup endpoint invoked by backend.sendKeyEvent on abort/error to prevent stuck keys. */
  async releaseHeldKeys() {
    await x11.releaseAllHeldKeys()
    return { released: true }
  },

  async typeText(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const text = String(params.text ?? '')
    if (text.length === 0) {
      return {
        dispatched: true,
        foregroundChanged: false,
        visual: { changed: false, ratio: 0, verified: true },
      }
    }

    const cdpAttempt = await tryCdp(target, (session) => session.typeText(text))
    if (cdpAttempt.handled) return cdpAttempt.result

    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      if (isAsciiWithWhitespace(text)) {
        await x11.typeAscii(text, target.windowId)
      } else {
        await pasteViaClipboard(target.windowId, text, x11)
      }
      return { foregroundChanged }
    })
  },

  async paste(params) {
    await assertSessionUnlocked()
    const target = await resolveTargetWindow(params)
    const text = String(params.text ?? '')
    const format = params.format === 'html' ? 'html' : 'text'
    const { foregroundChanged } = await x11.ensureOnTop(target.windowId)
    return withVisualVerify(target.windowId, async () => {
      await pasteViaClipboard(target.windowId, text, x11, {
        format,
        maxBytes: params.maxClipboardBytes,
        readTimeoutMs: params.pasteReadTimeoutMs,
      })
      return { foregroundChanged }
    })
  },

  async permissionStatus() {
    x11.assertX11Environment()
    const atspiOk = await atspiClient.isAvailable().catch(() => false)
    return { accessibility: Boolean(atspiOk), screenRecording: true }
  },

  async requestPermission() {
    return handlers.permissionStatus()
  },

  async openPermissionSettings() {
    throw new HelperError('UNSUPPORTED', 'Linux X11 has no system privacy dialog for computer use permissions')
  },

  async applicationIcons(params) {
    return getIconsByPaths(params?.paths ?? [])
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
    const result = await handler(params ?? {}, id)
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
        x11.releaseAllHeldKeys().catch(() => {})
        send({ id: message.id, result: { cancelled: true } })
      } else {
        tail = tail.then(() => dispatch(message)).catch(() => {})
      }
    }
    newline = buffer.indexOf('\n')
  }
})

// The Host closes stdin to retire this helper; let in-flight work answer before releasing resources.
process.stdin.on('end', () => {
  tail.finally(async () => {
    await Promise.allSettled([
      x11.releaseAllHeldKeys(),
      atspiClient.close(),
      cdpBridge.close(),
    ])
    x11.close()
    process.exit(0)
  })
})
