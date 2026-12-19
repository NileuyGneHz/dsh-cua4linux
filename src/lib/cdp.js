/**
 * cdp.js —— Chromium DevTools Protocol 客户端（零第三方依赖：node:http + Node 24 原生 WebSocket）。
 * 派生自 ethanrise/dsh-cua-linux/lib/cdp.js (MIT)，扩展对齐 @deepseek-ai/dsh-cua 完整契约。
 *
 * 为什么浏览器优先走 CDP 通道：
 *   - 完全不移动系统物理鼠标，不抢前台焦点，窗口被遮挡甚至最小化也能截图和交互；
 *   - Input.insertText 直接写入任意 Unicode/中文，不碰系统剪贴板；
 *   - Accessibility.getFullAXTree + DOM.resolveNode 可提供语义控件树与后台元素操作。
 *
 * 注意：
 *   1. 对 127.0.0.1 的 /json/* 探测使用 node:http 直连，避免 NODE_USE_ENV_PROXY=1 误把回环流量发给代理。
 *   2. Chrome 111+ 校验 WebSocket Origin，需要目标浏览器带 --remote-allow-origins=*（否则优雅降级）。
 */
import http from 'node:http'
import { WATCH_BEGIN, WATCH_READ } from './verify.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class CdpError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'CdpError'
  }
}

/** Direct loopback HTTP GET (bypasses HTTP_PROXY / NODE_USE_ENV_PROXY). */
function loopbackGetJson(port, path, timeoutMs = 800) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path,
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new CdpError('CDP_HTTP_ERROR', `GET 127.0.0.1:${port}${path} returned ${res.statusCode}`))
          return
        }
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (error) {
            reject(new CdpError('CDP_BAD_JSON', `Invalid JSON from 127.0.0.1:${port}${path}: ${error.message}`))
          }
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      reject(new CdpError('CDP_TIMEOUT', `Timed out reaching 127.0.0.1:${port}${path}`))
    })
    req.on('error', (error) => {
      reject(new CdpError('CDP_UNAVAILABLE', `Failed reaching 127.0.0.1:${port}${path}: ${error.message}`))
    })
  })
}

/** 探测本地端口是否存在存活的 DevTools 端点。 */
export async function hasDebugPort(port, timeoutMs = 800) {
  try {
    const info = await loopbackGetJson(port, '/json/version', timeoutMs)
    return Boolean(info && (info.Browser || info.webSocketDebuggerUrl))
  } catch {
    return false
  }
}

/** 获取指定端口的 DevTools 版本信息。 */
export async function getVersion(port, timeoutMs = 800) {
  return loopbackGetJson(port, '/json/version', timeoutMs)
}

/** 列出指定端口的所有 page targets。 */
export async function listTargets(port, timeoutMs = 1500) {
  const all = await loopbackGetJson(port, '/json/list', timeoutMs)
  return Array.isArray(all) ? all.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl) : []
}

/** 等待 DevTools 端口就绪（主要用于测试或主动拉起浏览器场景）。 */
export async function waitReady(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await hasDebugPort(port, 500)) return true
    await sleep(150)
  }
  throw new CdpError('CDP_TIMEOUT', `DevTools port ${port} did not become ready within ${timeoutMs}ms`)
}

/** CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function modifiersToBitmask(modifiers = []) {
  let mask = 0
  for (const mod of modifiers ?? []) {
    const lower = String(mod).toLowerCase()
    if (lower === 'alt' || lower === 'option') mask |= 1
    else if (lower === 'ctrl' || lower === 'control') mask |= 2
    else if (lower === 'meta' || lower === 'super' || lower === 'command' || lower === 'cmd') mask |= 4
    else if (lower === 'shift') mask |= 8
  }
  return mask
}

const SPECIAL_KEYS = {
  Return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  BackSpace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Del: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  Left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  Up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  Right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  Prior: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  Next: { key: 'PageDown', code: 'PageDown', vk: 34 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Insert: { key: 'Insert', code: 'Insert', vk: 45 },
  Shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
  Control: { key: 'Control', code: 'ControlLeft', vk: 17 },
  control: { key: 'Control', code: 'ControlLeft', vk: 17 },
  ctrl: { key: 'Control', code: 'ControlLeft', vk: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', vk: 18 },
  alt: { key: 'Alt', code: 'AltLeft', vk: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', vk: 91 },
  super: { key: 'Meta', code: 'MetaLeft', vk: 91 },
  command: { key: 'Meta', code: 'MetaLeft', vk: 91 },
}
for (let i = 1; i <= 12; i++) {
  SPECIAL_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, vk: 111 + i }
  SPECIAL_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, vk: 111 + i }
}

const SPECIAL_KEYS_LOWER = Object.fromEntries(
  Object.entries(SPECIAL_KEYS).map(([k, v]) => [k.toLowerCase(), v]),
)

export function describeKey(rawKey) {
  const name = String(rawKey)
  if (Object.prototype.hasOwnProperty.call(SPECIAL_KEYS, name)) return SPECIAL_KEYS[name]
  if (name.length === 1) {
    const ch = name
    const upper = ch.toUpperCase()
    let code = ''
    let vk = upper.charCodeAt(0)
    if (ch >= 'a' && ch <= 'z') code = `Key${upper}`
    else if (ch >= 'A' && ch <= 'Z') code = `Key${ch}`
    else if (ch >= '0' && ch <= '9') code = `Digit${ch}`
    else if (ch === ' ') { code = 'Space'; vk = 32 }
    return { key: ch, code, vk, text: ch }
  }
  const lower = name.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(SPECIAL_KEYS_LOWER, lower)) return SPECIAL_KEYS_LOWER[lower]
  return { key: name, code: name, vk: 0 }
}

/** 单条到指定 Chromium page target 的低层 CDP 连接。 */
export class CdpClient {
  constructor(timeoutMs = 10_000) {
    this.timeoutMs = timeoutMs
    this.ws = null
    this.seq = 0
    this.pending = new Map()
    this.target = null
    this.closed = true
  }

  get isOpen() {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  /** 连接到已选定的 page target 对象（含 webSocketDebuggerUrl）。 */
  async connectTarget(target) {
    if (!target?.webSocketDebuggerUrl) {
      throw new CdpError('CDP_INVALID_TARGET', 'Target has no webSocketDebuggerUrl')
    }
    this.target = target
    await this._open(target.webSocketDebuggerUrl)
    for (const domain of ['Page', 'Runtime', 'DOM', 'Accessibility']) {
      await this.send(`${domain}.enable`).catch(() => {})
    }
    return target
  }

  _open(wsUrl) {
    return new Promise((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { ws.close() } catch {}
        reject(new CdpError('CDP_TIMEOUT', `WebSocket open timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.ws = ws
        this.closed = false
        ws.addEventListener('message', (ev) => this._onMessage(ev))
        ws.addEventListener('close', () => {
          this.closed = true
          this.ws = null
          for (const [, entry] of this.pending) {
            clearTimeout(entry.timer)
            entry.reject(new CdpError('CDP_CLOSED', 'CDP WebSocket connection closed'))
          }
          this.pending.clear()
        })
        resolve()
      })

      ws.addEventListener('error', (ev) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(
          new CdpError(
            'CDP_CONNECT_FAILED',
            `WebSocket connect failed (Chrome 111+ requires --remote-allow-origins=*): ${ev.message || 'error'}`,
          ),
        )
      })
    })
  }

  _onMessage(ev) {
    let msg
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
    } catch {
      return
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(new CdpError('CDP_PROTOCOL_ERROR', `CDP ${entry.method}: ${msg.error.message}`))
      } else {
        entry.resolve(msg.result)
      }
    }
  }

  /** 发送一条 CDP 指令并等待结果。 */
  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.isOpen) {
      return Promise.reject(new CdpError('CDP_CLOSED', `Cannot send ${method}: CDP socket is not open`))
    }
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CdpError('CDP_TIMEOUT', `CDP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new CdpError('CDP_SEND_FAILED', `CDP ${method} send failed: ${error.message}`))
      }
    })
  }

  async evaluate(expression, { awaitPromise = false } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    })
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime exception'
      throw new CdpError('CDP_EVAL_ERROR', msg)
    }
    return res?.result?.value
  }

  async watchBegin() {
    return this.evaluate(WATCH_BEGIN).catch(() => null)
  }

  async watchRead() {
    return this.evaluate(WATCH_READ).catch(() => null)
  }

  async screenshotPng() {
    const res = await this.send('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(res.data, 'base64')
  }

  async dispatchMouseMove(x, y, modifiers = 0) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
      button: 'none',
    })
  }

  async dispatchClick(x, y, { button = 'left', clickCount = 1, modifiers = 0, holdMs = 0 } = {}) {
    await this.dispatchMouseMove(x, y, modifiers)
    for (let i = 1; i <= clickCount; i++) {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: i,
        modifiers,
      })
      if (holdMs > 0) await sleep(holdMs)
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: i,
        modifiers,
      })
    }
  }

  async dispatchDrag(fromX, fromY, toX, toY, { button = 'left', modifiers = 0, durationMs = 400, steps = 20 } = {}) {
    const totalSteps = Math.max(1, Math.min(240, Math.round(steps)))
    const stepDelay = Math.max(4, Math.round(durationMs / totalSteps))
    await this.dispatchMouseMove(fromX, fromY, modifiers)
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: fromX,
      y: fromY,
      button,
      clickCount: 1,
      modifiers,
    })
    try {
      for (let i = 1; i <= totalSteps; i++) {
        const t = i / totalSteps
        const cx = fromX + (toX - fromX) * t
        const cy = fromY + (toY - fromY) * t
        await this.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
          button,
          buttons: button === 'right' ? 2 : button === 'middle' ? 4 : 1,
          modifiers,
        })
        await sleep(stepDelay)
      }
    } finally {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: toX,
        y: toY,
        button,
        clickCount: 1,
        modifiers,
      })
    }
  }

  /**
   * 滚轮。遵循 @deepseek-ai/dsh-cua 契约：
   * deltaLinesY > 0 -> reveal content above (CDP deltaY < 0)
   * deltaLinesX > 0 -> reveal content left  (CDP deltaX < 0)
   */
  async dispatchScroll(x, y, deltaLinesX = 0, deltaLinesY = 0) {
    const PIXELS_PER_LINE = 100
    await this.dispatchMouseMove(x, y, 0)
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: -deltaLinesX * PIXELS_PER_LINE,
      deltaY: -deltaLinesY * PIXELS_PER_LINE,
    })
  }

  async insertText(text) {
    // 对齐 guidance.js:46：换行发 Return，制表符发 Tab，其余字符直接 Input.insertText
    const normalized = String(text).replace(/\r\n/g, '\n')
    const segments = normalized.split(/(\n|\t)/)
    for (const seg of segments) {
      if (seg === '') continue
      if (seg === '\n') await this.pressKey('Enter', [])
      else if (seg === '\t') await this.pressKey('Tab', [])
      else await this.send('Input.insertText', { text: seg })
    }
  }

  async pressKey(key, modifiers = []) {
    const info = describeKey(key)
    const modMask = modifiersToBitmask(modifiers)
    const hasNonShiftMod = (modMask & (1 | 2 | 4)) !== 0
    const base = {
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      modifiers: modMask,
    }
    await this.send('Input.dispatchKeyEvent', {
      type: info.text && !hasNonShiftMod ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(info.text && !hasNonShiftMod ? { text: info.text, unmodifiedText: info.text } : {}),
    })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  async sendKeyEvent(key, direction, modifiers = []) {
    const info = describeKey(key)
    const modMask = modifiersToBitmask(modifiers)
    const base = {
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      modifiers: modMask,
    }
    if (direction === 'down') {
      await this.send('Input.dispatchKeyEvent', {
        type: info.text ? 'keyDown' : 'rawKeyDown',
        ...base,
        ...(info.text ? { text: info.text, unmodifiedText: info.text } : {}),
      })
    } else {
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    }
  }

  async getFullAXTree(maxDepth) {
    const params = Number.isInteger(maxDepth) && maxDepth > 0 ? { depth: maxDepth } : {}
    return this.send('Accessibility.getFullAXTree', params)
  }

  async close() {
    this.closed = true
    if (this.ws) {
      try { this.ws.close() } catch {}
      this.ws = null
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new CdpError('CDP_CLOSED', 'CDP client closed'))
    }
    this.pending.clear()
  }
}
