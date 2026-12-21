/**
 * x11.js —— X11 后端（纯 JS，经 x11 包）。
 * 派生自 ethanrise/dsh-cua-linux (MIT)，适配 @deepseek-ai/dsh-cua 协议契约。
 *
 * 必须保留的 6 条踩坑要点（删除任意一条都会引入隐蔽故障）：
 *   1. XTEST FakeInput 第 4 参数必须是 root window，不是可选窗口 id。传 0 时
 *      鼠标移动和点击恰好还能用，但按键会被服务器静默丢弃——极易误判成"注入器是好的"。
 *   2. X.require('xtest', cb) 必须传回调，不传会在扩展加载完成时抛
 *      TypeError: callback is not a function。
 *   3. XRaiseWindow 在 mutter 下无效。置顶必须发 EWMH _NET_ACTIVE_WINDOW
 *      ClientMessage，且 source indication 用 2（pager）绕过防焦点窃取。
 *   4. 对子窗口直接 GetImage 在 compositor 下常拿到黑图。稳定做法：抓 root 再按窗口几何裁剪。
 *   5. 键盘走 GetKeyboardMapping 建 keysym -> (keycode, shift) 表，不写死键码（不同布局不同）。
 *   6. 不要用 pkill -f <pattern> 清理进程，它会匹配到执行它的 shell 自己。
 */
import x11 from 'x11'
import { encodePNG, xImageToRGBA } from './png.js'

const call = (X, method, ...args) =>
  new Promise((resolve, reject) => X[method](...args, (error, value) => {
    if (error) {
      reject(error)
      // node-x11 emits the error again unless the callback marks it handled.
      return true
    }
    resolve(value)
  }))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class X11Error extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'X11Error'
  }
}

const KEYSYMS = {
  Return: 0xff0d,
  Enter: 0xff0d,
  Tab: 0xff09,
  Escape: 0xff1b,
  Esc: 0xff1b,
  BackSpace: 0xff08,
  Backspace: 0xff08,
  Delete: 0xffff,
  Del: 0xffff,
  Space: 0x0020,
  space: 0x0020,
  Left: 0xff51,
  ArrowLeft: 0xff51,
  Up: 0xff52,
  ArrowUp: 0xff52,
  Right: 0xff53,
  ArrowRight: 0xff53,
  Down: 0xff54,
  ArrowDown: 0xff54,
  Home: 0xff50,
  End: 0xff57,
  Prior: 0xff55,
  PageUp: 0xff55,
  Next: 0xff56,
  PageDown: 0xff56,
  Insert: 0xff63,
  shift: 0xffe1,
  Shift: 0xffe1,
  control: 0xffe3,
  Control: 0xffe3,
  alt: 0xffe9,
  Alt: 0xffe9,
  super: 0xffeb,
  Super: 0xffeb,
}
for (let i = 1; i <= 12; i++) {
  KEYSYMS[`F${i}`] = 0xffbe + i - 1
  KEYSYMS[`f${i}`] = 0xffbe + i - 1
}

// 大小写不敏感查找表，覆盖协议常见按键别名（如 enter / tab / escape / arrowdown）
const KEYSYMS_LOWER = Object.fromEntries(
  Object.entries(KEYSYMS).map(([k, v]) => [k.toLowerCase(), v]),
)

const MOD_ALIASES = {
  ctrl: 'control',
  control: 'control',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  super: 'super',
  meta: 'super',
  command: 'super',
  cmd: 'super',
}

let state = null
const heldKeycodes = new Set()

/** 校验当前环境是否具备可用的 X11 会话。 */
export function assertX11Environment() {
  const sessionType = (process.env.XDG_SESSION_TYPE ?? '').toLowerCase()
  const display = process.env.DISPLAY ?? ''
  if (sessionType === 'wayland') {
    throw new X11Error(
      'WAYLAND_UNSUPPORTED',
      'Native Wayland sessions are not supported; XTEST input injection requires an X11 session.',
    )
  }
  if (!display.trim()) {
    if (process.env.WAYLAND_DISPLAY) {
      throw new X11Error(
        'WAYLAND_UNSUPPORTED',
        'WAYLAND_DISPLAY is set without X11 DISPLAY; native Wayland is not supported.',
      )
    }
    throw new X11Error('X11_UNAVAILABLE', 'DISPLAY is not set; X11 server is unavailable.')
  }
}

/** 建立（并复用）到 X server 的连接。 */
export async function connect() {
  if (state) return state
  assertX11Environment()
  let display
  try {
    display = await new Promise((resolve, reject) => {
      x11.createClient((error, d) => (error ? reject(error) : resolve(d)))
    })
  } catch (error) {
    throw new X11Error('X11_UNAVAILABLE', `Failed to connect to X11 (${process.env.DISPLAY}): ${error.message}`)
  }
  const X = display.client
  // Fire-and-forget XTEST requests can still emit asynchronous errors; write to stderr only.
  X.on('error', (error) => {
    process.stderr.write(`[dsh-cua-linux] X11 client error: ${error.message}\n`)
  })
  X.on('close', () => {
    if (state?.X === X) state = null
  })
  const root = display.screen[0].root
  // 踩坑 2：X.require(name, cb) 必须传回调，不传会在扩展加载完成时抛 TypeError
  let xtest
  try {
    xtest = await new Promise((resolve, reject) =>
      X.require('xtest', (error, extension) => {
        if (error) {
          reject(error)
          return true
        }
        resolve(extension)
      }),
    )
  } catch (error) {
    try { X.terminate?.() } catch {}
    throw new X11Error('X11_UNAVAILABLE', `XTEST extension unavailable: ${error.message}`)
  }

  const atoms = {
    netWmName: await call(X, 'InternAtom', false, '_NET_WM_NAME'),
    utf8: await call(X, 'InternAtom', false, 'UTF8_STRING'),
    netClientListStacking: await call(X, 'InternAtom', false, '_NET_CLIENT_LIST_STACKING'),
    netActiveWindow: await call(X, 'InternAtom', false, '_NET_ACTIVE_WINDOW'),
    netWmPid: await call(X, 'InternAtom', false, '_NET_WM_PID'),
    netWmState: await call(X, 'InternAtom', false, '_NET_WM_STATE'),
    netWmStateHidden: await call(X, 'InternAtom', false, '_NET_WM_STATE_HIDDEN'),
    netCurrentDesktop: await call(X, 'InternAtom', false, '_NET_CURRENT_DESKTOP'),
    netWmDesktop: await call(X, 'InternAtom', false, '_NET_WM_DESKTOP'),
    netWmIcon: await call(X, 'InternAtom', false, '_NET_WM_ICON'),
  }

  state = {
    display,
    X,
    root,
    xtest,
    atoms,
    screen: {
      width: display.screen[0].pixel_width,
      height: display.screen[0].pixel_height,
    },
    keymap: null,
  }
  return state
}

/** 释放所有通过 sendKeyEvent(..., 'down') 按下但尚未抬起的键码。 */
export async function releaseAllHeldKeys() {
  const codes = [...heldKeycodes]
  heldKeycodes.clear()
  if (!state || codes.length === 0) return codes.length
  const { xtest, X, root } = state
  for (const code of codes.reverse()) {
    try {
      xtest.FakeInput(3, code, 0, root, 0, 0) // 3 = KeyRelease
    } catch { /* ignore during teardown */ }
  }
  try { X.Flush?.() } catch { /* ignore */ }
  return codes.length
}

export function close() {
  if (state) {
    // 同步发出剩余 KeyRelease 防止修饰键卡死
    if (heldKeycodes.size > 0) {
      const codes = [...heldKeycodes].reverse()
      heldKeycodes.clear()
      const { xtest, X, root } = state
      for (const code of codes) {
        try { xtest.FakeInput(3, code, 0, root, 0, 0) } catch { /* ignore */ }
      }
      try { X.Flush?.() } catch { /* ignore */ }
    }
    try { state.X.terminate?.() } catch { /* ignore */ }
    state = null
  }
}

export async function screenSize() {
  const { screen } = await connect()
  return { width: screen.width, height: screen.height }
}

async function getPropData(wid, atom, maxLen = 4096) {
  const { X } = await connect()
  const p = await call(X, 'GetProperty', false, wid, atom, 0, 0, maxLen)
  return p?.data && p.data.length ? p.data : null
}

async function getTitle(wid) {
  const { X, atoms } = await connect()
  const utf8 = await getPropData(wid, atoms.netWmName)
  if (utf8) return utf8.toString('utf8')
  const legacy = await getPropData(wid, X.atoms.WM_NAME)
  return legacy ? legacy.toString('latin1').replace(/\0+$/, '') : ''
}

async function getApp(wid) {
  const { X } = await connect()
  const data = await getPropData(wid, X.atoms.WM_CLASS)
  if (!data) return ''
  const parts = data.toString('latin1').split('\0').filter(Boolean)
  return parts[1] || parts[0] || ''
}

async function getPid(wid) {
  const { atoms } = await connect()
  const data = await getPropData(wid, atoms.netWmPid, 16)
  return data && data.length >= 4 ? data.readUInt32LE(0) : null
}

async function getCurrentDesktop() {
  const { root, atoms } = await connect()
  const data = await getPropData(root, atoms.netCurrentDesktop, 4)
  return data && data.length >= 4 ? data.readUInt32LE(0) : null
}

async function isWindowHidden(wid) {
  const { atoms } = await connect()
  const data = await getPropData(wid, atoms.netWmState, 64)
  if (!data) return false
  for (let offset = 0; offset + 4 <= data.length; offset += 4) {
    if (data.readUInt32LE(offset) === atoms.netWmStateHidden) return true
  }
  return false
}

/** 读取单个窗口的完整记录；窗口不存在时返回 null。 */
export async function windowInfo(wid, currentDesktop = undefined) {
  const { X, root, atoms } = await connect()
  try {
    const [attrs, g, tc, app, title, pid, hidden, desktopBuf] = await Promise.all([
      call(X, 'GetWindowAttributes', wid),
      call(X, 'GetGeometry', wid),
      call(X, 'TranslateCoordinates', wid, root, 0, 0),
      getApp(wid),
      getTitle(wid),
      getPid(wid),
      isWindowHidden(wid),
      getPropData(wid, atoms.netWmDesktop, 4),
    ])
    const desk = currentDesktop === undefined ? await getCurrentDesktop() : currentDesktop
    let onCurrentSpace = null
    if (desk !== null && desktopBuf && desktopBuf.length >= 4) {
      const winDesk = desktopBuf.readUInt32LE(0)
      onCurrentSpace = winDesk === 0xffffffff || winDesk === desk
    }
    return {
      windowId: wid,
      appName: app || 'unknown',
      title: title || `window ${wid}`,
      bounds: { x: tc.destX, y: tc.destY, width: g.width, height: g.height },
      isOnScreen: attrs.mapState === 2 && !hidden,
      onCurrentSpace,
      pid: pid && pid > 0 ? pid : null,
      mapState: attrs.mapState,
    }
  } catch {
    return null
  }
}

/**
 * 枚举窗口（按自顶向下堆叠顺序）。
 * @param {{ minArea?: number, onlyMapped?: boolean }} [options]
 */
export async function listWindows({ minArea = 4, onlyMapped = true } = {}) {
  const { X, root, atoms } = await connect()
  const [managed, currentDesktop] = await Promise.all([
    getPropData(root, atoms.netClientListStacking),
    getCurrentDesktop(),
  ])
  const windows = []
  if (managed) {
    for (let offset = 0; offset + 4 <= managed.length; offset += 4) {
      windows.push(managed.readUInt32LE(offset))
    }
  } else {
    windows.push(...(await call(X, 'QueryTree', root)).children)
  }

  const rows = await Promise.all(windows.map(async (wid) => {
    const info = await windowInfo(wid, currentDesktop)
    if (!info) return null
    if (onlyMapped && info.mapState !== 2) return null
    if (info.bounds.width * info.bounds.height < minArea) return null
    return info
  }))

  // _NET_CLIENT_LIST_STACKING / QueryTree 是自下而上，反过来 = 自顶向下（越靠前越上层）
  return rows.filter(Boolean).reverse()
}

/** 当前拥有焦点的顶层窗口 ID（若无则返回 null）。 */
export async function focusedWindowId() {
  const { root, atoms } = await connect()
  try {
    const data = await getPropData(root, atoms.netActiveWindow, 4)
    if (data && data.length >= 4) {
      const wid = data.readUInt32LE(0)
      if (wid > 0) return wid
    }
  } catch { /* ignore */ }
  return null
}

export async function hasFocus(wid) {
  const { X, root } = await connect()
  let { focus } = await call(X, 'GetInputFocus')
  while (focus > 1 && focus !== root) {
    if (focus === wid) return true
    try {
      focus = (await call(X, 'QueryTree', focus)).parent
    } catch {
      return false
    }
  }
  return false
}

async function requireFocus(wid) {
  if (!(await hasFocus(wid))) {
    throw new X11Error('FOCUS_LOST', 'The target window does not have keyboard focus.')
  }
}

/**
 * 把窗口提到最前并获取焦点。
 * 踩坑 3：XRaiseWindow 在 mutter 下无效，必须发 EWMH _NET_ACTIVE_WINDOW ClientMessage，
 * 且 source indication = 2 (pager) 才能绕过防焦点窃取。
 */
export async function ensureOnTop(wid) {
  const beforeFocused = await focusedWindowId()
  if (await hasFocus(wid)) return { foregroundChanged: false }
  const { X, root, atoms } = await connect()
  const ev = Buffer.alloc(32)
  ev[0] = 33              // ClientMessage
  ev[1] = 32              // format = 32
  ev.writeUInt32LE(wid >>> 0, 4)
  ev.writeUInt32LE(atoms.netActiveWindow >>> 0, 8)
  ev.writeUInt32LE(2, 12) // source indication: 2 = pager（绕过防焦点窃取）
  ev.writeUInt32LE(0, 16) // timestamp: CurrentTime
  const active = await getPropData(root, atoms.netActiveWindow, 1)
  ev.writeUInt32LE(active?.length >= 4 ? active.readUInt32LE(0) : 0, 20)
  ev.writeUInt32LE(0, 24)
  ev.writeUInt32LE(0, 28)
  // SubstructureRedirectMask | SubstructureNotifyMask
  await call(X, 'SendEvent', root, false, 0x00180000, ev)
  for (let attempt = 0; attempt < 16; attempt++) {
    if (await hasFocus(wid)) return { foregroundChanged: beforeFocused !== wid }
    await sleep(25)
  }
  throw new X11Error('ACTIVATE_FAILED', `The window manager did not focus window ${wid}.`)
}

/** 窗口本地坐标 -> root 坐标。 */
async function toRoot(wid, x, y) {
  const { X, root } = await connect()
  const tc = await call(X, 'TranslateCoordinates', wid, root, Math.round(x), Math.round(y))
  return { x: tc.destX, y: tc.destY }
}

async function fakeInput(type, detail, x = 0, y = 0, delayMs = 18) {
  // 踩坑 1：第 4 个参数必须是 root window，不是「窗口 id 可有可无」——传 0 时按键会被
  // 服务器静默丢弃（按钮/移动恰好还能用，所以很容易误判成"注入器是好的"）。
  const { xtest, X, root } = await connect()
  xtest.FakeInput(type, detail, 0, root, Math.round(x), Math.round(y))
  X.Flush?.()
  if (delayMs > 0) await sleep(delayMs)
}

/** 把指针移到窗口本地坐标。 */
export async function movePointer(wid, x, y) {
  const p = await toRoot(wid, x, y)
  await fakeInput(6, 0, p.x, p.y) // 6 = MotionNotify
  return p
}

/** 校验指针所在像素是否真的命中目标窗口（防遮挡误点）。 */
async function requirePointerTarget(wid, point) {
  const { X, root } = await connect()
  let current = root
  while (current) {
    const hit = await call(X, 'QueryPointer', current)
    if (hit.rootX !== point.x || hit.rootY !== point.y) break
    if (current === wid) return
    current = hit.child
  }
  throw new X11Error(
    'POINTER_OCCLUDED',
    'The pointer does not hit the target window at the requested position (window may be occluded or out of bounds).',
  )
}

async function ensureKeymap() {
  const { X, keymap } = await connect()
  if (keymap) return keymap
  // 踩坑 5：通过 GetKeyboardMapping 建 keysym -> (keycode, shift) 表，不写死键码
  const rows = await call(X, 'GetKeyboardMapping', 8, 248)
  const map = new Map()
  rows.forEach((row, i) => {
    const keycode = 8 + i
    row.forEach((ks, level) => {
      if (ks && !map.has(ks)) map.set(ks, { keycode, shift: level % 2 === 1 })
    })
  })
  state.keymap = map
  return map
}

function keysymOf(name) {
  const raw = String(name)
  if (Object.prototype.hasOwnProperty.call(KEYSYMS, raw)) return KEYSYMS[raw]
  if (raw.length === 1) {
    const code = raw.charCodeAt(0)
    if (code >= 0x20 && code <= 0x7e) return code
    throw new X11Error('NON_ASCII_KEY', `Non-ASCII character ${JSON.stringify(raw)} cannot be injected via XTEST; use clipboard paste.`)
  }
  const lower = raw.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(KEYSYMS_LOWER, lower)) return KEYSYMS_LOWER[lower]
  throw new X11Error('INVALID_KEY', `Unknown key name: ${JSON.stringify(raw)}`)
}

async function resolveModifierCodes(modifiers = []) {
  if (!modifiers || modifiers.length === 0) return []
  const map = await ensureKeymap()
  const codes = []
  for (const mod of modifiers) {
    const canonical = MOD_ALIASES[String(mod).toLowerCase()]
    if (!canonical) {
      if (String(mod).toLowerCase() === 'fn') continue
      throw new X11Error('INVALID_KEY', `Unsupported modifier: ${JSON.stringify(mod)}`)
    }
    const hit = map.get(KEYSYMS[canonical])
    if (!hit) throw new X11Error('INVALID_KEY', `Modifier ${canonical} is unavailable in current keymap`)
    codes.push(hit.keycode)
  }
  return codes
}

async function withModifiers(modifiers, fn) {
  const codes = await resolveModifierCodes(modifiers)
  const held = []
  try {
    for (const code of codes) {
      await fakeInput(2, code) // KeyPress
      held.push(code)
    }
    return await fn()
  } finally {
    for (const code of held.reverse()) {
      await fakeInput(3, code) // KeyRelease
    }
  }
}

/**
 * 点击。button: 1 左 / 2 中 / 3 右。
 * 调用方应先 ensureOnTop，否则 requirePointerTarget 会拒绝被遮挡的目标。
 */
export async function click(wid, x, y, { button = 1, count = 1, modifiers = [], holdMs = 0 } = {}) {
  const p = await movePointer(wid, x, y)
  await withModifiers(modifiers, async () => {
    for (let i = 0; i < count; i++) {
      await requirePointerTarget(wid, p)
      await fakeInput(4, button, p.x, p.y, holdMs > 0 ? holdMs : 18) // ButtonPress
      await fakeInput(5, button, p.x, p.y)                           // ButtonRelease
    }
  })
}

/**
 * 拖拽：从 (fromX, fromY) 按住拖动到 (toX, toY)。
 */
export async function drag(
  wid,
  fromX,
  fromY,
  toX,
  toY,
  { button = 1, modifiers = [], durationMs = 400, steps = 20 } = {},
) {
  const start = await movePointer(wid, fromX, fromY)
  const end = await toRoot(wid, toX, toY)
  await requirePointerTarget(wid, start)
  const totalSteps = Math.max(1, Math.min(240, Math.round(steps)))
  const stepDelay = Math.max(4, Math.round(durationMs / totalSteps))
  await withModifiers(modifiers, async () => {
    await fakeInput(4, button, start.x, start.y, 18) // ButtonPress
    try {
      for (let i = 1; i <= totalSteps; i++) {
        const t = i / totalSteps
        const cx = Math.round(start.x + (end.x - start.x) * t)
        const cy = Math.round(start.y + (end.y - start.y) * t)
        await fakeInput(6, 0, cx, cy, stepDelay) // MotionNotify
      }
    } finally {
      await fakeInput(5, button, end.x, end.y, 18) // ButtonRelease
    }
  })
}

/**
 * 将 scrollLines 的 (deltaLinesX, deltaLinesY) 映射为 X11 滚轮按钮序列。
 * 严格遵循 @deepseek-ai/dsh-cua guidance.js:39：
 *   deltaLinesY > 0 -> 向上滚 (button 4)
 *   deltaLinesY < 0 -> 向下滚 (button 5)
 *   deltaLinesX > 0 -> 向左滚 (button 6)
 *   deltaLinesX < 0 -> 向右滚 (button 7)
 */
export function scrollButtonsForDelta(deltaLinesX = 0, deltaLinesY = 0) {
  const buttons = []
  const dy = Math.round(deltaLinesY)
  const dx = Math.round(deltaLinesX)
  if (dy !== 0) {
    const btn = dy > 0 ? 4 : 5
    for (let i = 0; i < Math.abs(dy); i++) buttons.push(btn)
  }
  if (dx !== 0) {
    const btn = dx > 0 ? 6 : 7
    for (let i = 0; i < Math.abs(dx); i++) buttons.push(btn)
  }
  return buttons
}

/**
 * 滚轮（官方 deltaLines 约定）：positive deltaLinesY/deltaLinesX reveal content above/left.
 */
export async function scrollLines(wid, x, y, deltaLinesX = 0, deltaLinesY = 0) {
  const buttons = scrollButtonsForDelta(deltaLinesX, deltaLinesY)
  if (buttons.length === 0) return
  const p = await movePointer(wid, x, y)
  for (const btn of buttons) {
    await requirePointerTarget(wid, p)
    await fakeInput(4, btn, p.x, p.y)
    await fakeInput(5, btn, p.x, p.y)
  }
}

/** 滚轮：vertical -> 4(up)/5(down)，horizontal -> 6(left)/7(right)。dir > 0 向下/向右。 */
export async function scroll(wid, x, y, { notches = 3, axis = 'v', dir = 1 } = {}) {
  const count = Math.abs(Math.round(notches))
  if (count === 0) return
  const p = await movePointer(wid, x, y)
  const btn = axis === 'h' ? (dir > 0 ? 7 : 6) : (dir > 0 ? 5 : 4)
  for (let i = 0; i < count; i++) {
    await requirePointerTarget(wid, p)
    await fakeInput(4, btn, p.x, p.y)
    await fakeInput(5, btn, p.x, p.y)
  }
}

/** 按组合键，如 "ctrl+shift+t" / "Return" / "a"。 */
export async function pressKey(combo, wid) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0) throw new X11Error('INVALID_KEY', 'Empty key combo')
  const mods = parts.slice(0, -1)
  const base = parts[parts.length - 1]
  const map = await ensureKeymap()
  const keysym = keysymOf(base)
  if (!map.has(keysym)) {
    throw new X11Error('INVALID_KEY', `The current keyboard layout cannot send key ${JSON.stringify(base)}.`)
  }
  if (wid !== undefined) await requireFocus(wid)
  await withModifiers(mods, () => tapKeysymNoMods(keysym))
}

/** 发送单次 KeyPress ("down") 或 KeyRelease ("up") 事件，并维护按住键集合。 */
export async function sendKeyEvent(key, direction, wid) {
  const map = await ensureKeymap()
  const canonicalMod = MOD_ALIASES[String(key).toLowerCase()]
  const keysym = canonicalMod ? KEYSYMS[canonicalMod] : keysymOf(key)
  const hit = map.get(keysym)
  if (!hit) {
    throw new X11Error('INVALID_KEY', `The current keyboard layout cannot send key ${JSON.stringify(key)}.`)
  }
  if (wid !== undefined) await requireFocus(wid)
  const eventType = direction === 'down' ? 2 : 3
  await fakeInput(eventType, hit.keycode)
  if (direction === 'down') {
    heldKeycodes.add(hit.keycode)
  } else {
    heldKeycodes.delete(hit.keycode)
  }
}

/** 只按主键（Shift 由 keymap 自动处理）。 */
async function tapKeysymNoMods(ks) {
  const map = await ensureKeymap()
  const hit = map.get(ks)
  if (!hit) throw new X11Error('INVALID_KEY', `Keysym 0x${ks.toString(16)} is missing in current keymap`)
  if (hit.shift) {
    const shiftCode = map.get(KEYSYMS.shift)?.keycode
    await fakeInput(2, shiftCode)
    await fakeInput(2, hit.keycode)
    await fakeInput(3, hit.keycode)
    await fakeInput(3, shiftCode)
  } else {
    await fakeInput(2, hit.keycode)
    await fakeInput(3, hit.keycode)
  }
}

/** 逐字输入可见 ASCII，并支持 \r\n / \n -> Return、\t -> Tab（非 ASCII 会明确报错，不静默丢字）。 */
export async function typeAscii(text, wid) {
  const normalized = String(text).replace(/\r\n/g, '\n')
  for (const ch of normalized) {
    if (wid !== undefined) await requireFocus(wid)
    if (ch === '\n' || ch === '\r') await tapKeysymNoMods(KEYSYMS.Return)
    else if (ch === '\t') await tapKeysymNoMods(KEYSYMS.Tab)
    else if (ch === ' ') await tapKeysymNoMods(0x20)
    else await tapKeysymNoMods(keysymOf(ch))
  }
}

/**
 * 抓原始像素（RGBA），用于动作前后差异比较与截图编码。
 * 踩坑 4：对子窗口直接 GetImage 在 compositor 下常拿到黑图，统一抓 root 再裁剪。
 * @returns {Promise<{x:number,y:number,width:number,height:number,offsetX:number,offsetY:number,rgba:Buffer}>}
 */
export async function captureRaw(win = null) {
  const { X, root, screen } = await connect()
  let x = 0
  let y = 0
  let w = screen.width
  let h = screen.height
  let offsetX = 0
  let offsetY = 0
  if (win) {
    let g
    let tc
    try {
      g = await call(X, 'GetGeometry', win)
      tc = await call(X, 'TranslateCoordinates', win, root, 0, 0)
    } catch {
      throw new X11Error('WINDOW_GONE', `Window ${win} no longer exists; list windows again.`)
    }
    x = Math.max(0, tc.destX)
    y = Math.max(0, tc.destY)
    offsetX = x - tc.destX
    offsetY = y - tc.destY
    w = Math.min(tc.destX + g.width, screen.width) - x
    h = Math.min(tc.destY + g.height, screen.height) - y
    if (w <= 0 || h <= 0) {
      throw new X11Error('WINDOW_OFFSCREEN', `Window ${win} is outside the visible screen area.`)
    }
  }
  const img = await call(X, 'GetImage', 2, root, x, y, w, h, 0xffffffff)
  return { x, y, width: w, height: h, offsetX, offsetY, rgba: xImageToRGBA(img.data, w, h) }
}

/**
 * 截图。win 为空则抓全屏。
 * @returns {Promise<{x:number,y:number,width:number,height:number,offsetX:number,offsetY:number,png:Buffer}>}
 */
export async function screenshot(win = null) {
  const raw = await captureRaw(win)
  const { x, y, width, height, offsetX, offsetY, rgba } = raw
  return { x, y, width, height, offsetX, offsetY, png: encodePNG(width, height, rgba) }
}

/**
 * 只抓一块区域（box 为窗口本地坐标，越界部分裁掉）。
 */
export async function captureBox(win, box) {
  const { X, root, screen } = await connect()
  let ox = 0
  let oy = 0
  let ww = screen.width
  let wh = screen.height
  if (win) {
    const g = await call(X, 'GetGeometry', win)
    const tc = await call(X, 'TranslateCoordinates', win, root, 0, 0)
    ox = Math.max(0, tc.destX)
    oy = Math.max(0, tc.destY)
    ww = Math.min(g.width, screen.width - ox)
    wh = Math.min(g.height, screen.height - oy)
  }
  const x = Math.max(0, Math.min(ww - 1, Math.round(box.x)))
  const y = Math.max(0, Math.min(wh - 1, Math.round(box.y)))
  const w = Math.max(1, Math.min(ww - x, Math.round(box.w)))
  const h = Math.max(1, Math.min(wh - y, Math.round(box.h)))
  const img = await call(X, 'GetImage', 2, root, ox + x, oy + y, w, h, 0xffffffff)
  return { width: w, height: h, rgba: xImageToRGBA(img.data, w, h), box: { x, y, w, h } }
}

/** 窗口尺寸。 */
export async function windowSize(wid) {
  const { X } = await connect()
  try {
    const g = await call(X, 'GetGeometry', wid)
    return { width: g.width, height: g.height }
  } catch {
    throw new X11Error('WINDOW_GONE', `Window ${wid} no longer exists; list windows again.`)
  }
}

/**
 * 读取 _NET_WM_ICON 属性，选择最接近 48x48 的图标并转换为 RGBA Buffer。
 * @returns {Promise<{ width: number, height: number, rgba: Buffer } | null>}
 */
export async function getWindowIconRGBA(wid) {
  const { atoms } = await connect()
  try {
    const data = await getPropData(wid, atoms.netWmIcon, 262144)
    if (!data || data.length < 12) return null

    const target = 48
    let best = null
    let bestScore = Infinity
    let offset = 0
    while (offset + 8 <= data.length) {
      const width = data.readUInt32LE(offset)
      const height = data.readUInt32LE(offset + 4)
      offset += 8
      const pixelCount = width * height
      const byteLen = pixelCount * 4
      if (width === 0 || height === 0 || offset + byteLen > data.length) break
      const score = Math.abs(width - target) + Math.abs(height - target)
      if (score < bestScore) {
        bestScore = score
        best = { width, height, start: offset, pixelCount }
      }
      offset += byteLen
    }
    if (!best) return null

    const rgba = Buffer.alloc(best.pixelCount * 4)
    for (let i = 0; i < best.pixelCount; i++) {
      const argb = data.readUInt32LE(best.start + i * 4)
      const o = i * 4
      rgba[o] = (argb >>> 16) & 0xff     // R
      rgba[o + 1] = (argb >>> 8) & 0xff  // G
      rgba[o + 2] = argb & 0xff          // B
      rgba[o + 3] = (argb >>> 24) & 0xff // A
    }
    return { width: best.width, height: best.height, rgba }
  } catch {
    return null
  }
}
