/**
 * cdp-bridge.js —— 将 X11 窗口透明桥接到 Chromium/Edge/Electron CDP 会话。
 *
 * 核心职责：
 *   1. 从 /proc/<pid>/cmdline（及父进程）自动提取 --remote-debugging-port，或探测配置端口；
 *   2. 按窗口标题匹配对应的 page target，维护可复用连接，端口不可用时优雅返回 null；
 *   3. 自动换算 HiDPI 截图设备像素 -> CSS 视口坐标；
 *   4. 提供零物理指针、不抢焦点的输入/截图/DOM 突变校验，以及基于 Accessibility.getFullAXTree
 *      的网页控件树与元素级动作（含 <input type="password"> 严格脱敏）。
 */
import { randomUUID } from 'node:crypto'
import { readFile, readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { CdpClient, CdpError, hasDebugPort, listTargets, modifiersToBitmask } from './cdp.js'
import { judgeDom } from './verify.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const CHROMIUM_RE = /(?:chrom|edge|electron|brave|vivaldi|opera|code)/i
const BROWSER_TITLE_SUFFIX_RE = /\s+[-—–]\s+(?:Google Chrome|Microsoft Edge|Chromium|Brave|Vivaldi|Opera)(?:\s+\(.+\))?$/i

function normalizeTitle(title) {
  return String(title ?? '').replace(BROWSER_TITLE_SUFFIX_RE, '').trim().toLowerCase()
}

async function readCmdlineRaw(pid) {
  try {
    return await readFile(`/proc/${pid}/cmdline`, 'utf8')
  } catch {
    return ''
  }
}

async function readParentPid(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
    const parts = afterComm.split(' ')
    const ppid = Number(parts[1])
    return Number.isInteger(ppid) && ppid > 1 ? ppid : null
  } catch {
    return null
  }
}

async function readExeName(pid) {
  try {
    return basename(await readlink(`/proc/${pid}/exe`))
  } catch {
    return ''
  }
}

/** 从进程及其父进程命令行中提取 --remote-debugging-port=<port>（兼容 Chrome 重写 cmdline 为空格拼接的情况）。 */
export async function findDebugPortForPid(pid) {
  if (!pid || pid <= 0) return null
  let cur = pid
  for (let depth = 0; depth < 5 && cur && cur > 1; depth++) {
    const raw = await readCmdlineRaw(cur)
    const match = raw.match(/(?:^|[\0\s])--remote-debugging-port(?:=|[\0\s]+)(\d{1,5})(?:$|[\0\s])/)
    if (match) {
      const port = Number(match[1])
      if (Number.isInteger(port) && port > 0 && port < 65536) return port
    }
    cur = await readParentPid(cur)
  }
  return null
}

/** 判断窗口/进程是否属于 Chromium/Electron 系浏览器。 */
async function isChromiumWindow(win) {
  if (CHROMIUM_RE.test(win.appName ?? '')) return true
  if (win.pid) {
    const exe = await readExeName(win.pid)
    if (CHROMIUM_RE.test(exe)) return true
  }
  return false
}

/** 根据窗口标题在多个 page targets 中挑选最匹配的 tab。 */
export function matchTargetByTitle(targets, windowTitle) {
  if (!targets || targets.length === 0) return null
  const want = normalizeTitle(windowTitle)
  if (!want) return targets[0]
  const exact = targets.find((t) => normalizeTitle(t.title) === want)
  if (exact) return exact
  const starts = targets.find((t) => {
    const tt = normalizeTitle(t.title)
    return tt && (want.startsWith(tt) || tt.startsWith(want))
  })
  if (starts) return starts
  const includes = targets.find((t) => {
    const tt = normalizeTitle(t.title)
    return tt && (want.includes(tt) || tt.includes(want))
  })
  if (includes) return includes
  return targets.length === 1 ? targets[0] : null
}

function readPngDimensions(png) {
  if (!Buffer.isBuffer(png) || png.length < 24) {
    throw new CdpError('CDP_BAD_IMAGE', 'Invalid PNG buffer returned by Page.captureScreenshot')
  }
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  }
}

/** 单个窗口绑定的高层 CDP 会话（实现统一的非侵入式桌面操作契约）。 */
export class CdpSession {
  constructor(client, { port, target, windowId = null, bounds = null } = {}) {
    this.client = client
    this.port = port
    this.target = target
    this.windowId = windowId
    this.bounds = bounds
    this.scaleX = 1
    this.scaleY = 1
    this.lastViewport = null
    this.snapshots = new Map() // snapshotId -> { elements: Map<elementId, nodeRecord> }
    this.latestSnapshotId = null
  }

  get isOpen() {
    return this.client.isOpen
  }

  async _syncViewport() {
    const metrics = await this.client.evaluate(
      '({ dpr: window.devicePixelRatio || 1, w: window.innerWidth || document.documentElement.clientWidth || 1, h: window.innerHeight || document.documentElement.clientHeight || 1 })',
    )
    this.lastViewport = metrics
    return metrics
  }

  /** 将基于截图设备像素的坐标转换为 CDP CSS 视口坐标。 */
  _toCssPoint(x, y) {
    return {
      x: Number(x) * this.scaleX,
      y: Number(y) * this.scaleY,
    }
  }

  async _withDomVerify(actionFn) {
    await this.client.watchBegin()
    await actionFn()
    await sleep(80)
    const dom = await this.client.watchRead()
    const judged = judgeDom(dom)
    return {
      dispatched: true,
      foregroundChanged: false,
      visual: {
        changed: judged.verified === true,
        ratio: judged.verified === true ? 1 : 0,
        verified: judged.verified !== null,
        channel: 'cdp',
        ...(dom ? { domMutations: dom.mutations, urlChanged: dom.urlChanged } : {}),
        ...(judged.verified === false ? { warning: judged.text } : {}),
      },
    }
  }

  /** 截取渲染帧 PNG（窗口被遮挡或最小化依然有效），并同步 DPR 坐标映射。 */
  async screenshot(boundsOverride = null) {
    const [viewport, png] = await Promise.all([
      this._syncViewport(),
      this.client.screenshotPng(),
    ])
    const { width: pixelWidth, height: pixelHeight } = readPngDimensions(png)
    this.scaleX = pixelWidth > 0 ? viewport.w / pixelWidth : 1
    this.scaleY = pixelHeight > 0 ? viewport.h / pixelHeight : 1
    const baseBounds = boundsOverride ?? this.bounds ?? { x: 0, y: 0, width: pixelWidth, height: pixelHeight }
    return {
      mimeType: 'image/png',
      data: png.toString('base64'),
      pixelWidth,
      pixelHeight,
      windowId: this.windowId ?? 1,
      bounds: {
        x: baseBounds.x,
        y: baseBounds.y,
        width: pixelWidth,
        height: pixelHeight,
      },
      coordinateSpace: 'window-pixels',
    }
  }

  async click(x, y, { mouseButton = 'left', clickCount = 1, modifiers = [], holdMs = 0 } = {}) {
    const pt = this._toCssPoint(x, y)
    const modMask = modifiersToBitmask(modifiers)
    return this._withDomVerify(() =>
      this.client.dispatchClick(pt.x, pt.y, {
        button: mouseButton,
        clickCount,
        modifiers: modMask,
        holdMs,
      }),
    )
  }

  async mouseMove(x, y) {
    const pt = this._toCssPoint(x, y)
    await this.client.dispatchMouseMove(pt.x, pt.y, 0)
    return {
      dispatched: true,
      foregroundChanged: false,
      hoverRoute: 'accessibility',
      systemPointerMoved: false,
    }
  }

  async drag(fromX, fromY, toX, toY, { mouseButton = 'left', modifiers = [], durationMs = 400, steps = 20 } = {}) {
    const from = this._toCssPoint(fromX, fromY)
    const to = this._toCssPoint(toX, toY)
    const modMask = modifiersToBitmask(modifiers)
    return this._withDomVerify(() =>
      this.client.dispatchDrag(from.x, from.y, to.x, to.y, {
        button: mouseButton,
        modifiers: modMask,
        durationMs,
        steps,
      }),
    )
  }

  async scroll(x, y, deltaLinesX = 0, deltaLinesY = 0) {
    const pt = this._toCssPoint(x, y)
    return this._withDomVerify(() => this.client.dispatchScroll(pt.x, pt.y, deltaLinesX, deltaLinesY))
  }

  async typeText(text) {
    return this._withDomVerify(() => this.client.insertText(text))
  }

  async pressKey(key, modifiers = []) {
    return this._withDomVerify(() => this.client.pressKey(key, modifiers))
  }

  async sendKeyEvent(key, direction, modifiers = []) {
    await this.client.sendKeyEvent(key, direction, modifiers)
    return { dispatched: true, foregroundChanged: false }
  }

  /** 收集页面中所有 <input type="password"> 的 backendNodeId，确保 AX 树严格脱敏。 */
  async _collectPasswordBackendNodeIds() {
    const ids = new Set()
    try {
      const doc = await this.client.send('DOM.getDocument', { depth: 0 })
      const q = await this.client.send('DOM.querySelectorAll', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="password"]',
      })
      for (const nid of q.nodeIds ?? []) {
        const desc = await this.client.send('DOM.describeNode', { nodeId: nid }).catch(() => null)
        if (desc?.node?.backendNodeId) ids.add(desc.node.backendNodeId)
      }
    } catch { /* ignore */ }
    return ids
  }

  /** 读取网页无障碍树，生成紧凑 tree 与 snapshotId -> elementId 映射。 */
  async observe({ maxElements = 2000, maxDepth = 25, details = false } = {}) {
    // 每次新读替换旧快照，失败时清除当前快照（符合官方 guidance.js:26）
    this.snapshots.clear()
    this.latestSnapshotId = null

    const [ax, passwordNodeIds] = await Promise.all([
      this.client.getFullAXTree(maxDepth),
      this._collectPasswordBackendNodeIds(),
    ])
    const nodes = ax?.nodes ?? []
    const byId = new Map(nodes.map((n) => [n.nodeId, n]))
    const roots = nodes.filter((n) => !n.parentId || !byId.has(n.parentId))

    const snapshotId = `cdp-snap-${randomUUID()}`
    const elements = new Map()
    const lines = []
    let truncated = false
    let seq = 0

    const stack = roots.slice().reverse().map((node) => ({ node, depth: 0 }))
    while (stack.length > 0) {
      const { node, depth } = stack.pop()
      if (depth > maxDepth) {
        truncated = true
        continue
      }
      const role = String(node.role?.value ?? 'unknown')
      const ignored = node.ignored === true || role === 'InlineTextBox' || role === 'LineBreak'

      if (!ignored) {
        if (seq >= maxElements) {
          truncated = true
          break
        }
        const props = Object.fromEntries(
          (node.properties ?? []).map((p) => [p.name, p.value?.value]),
        )
        const isPassword =
          (node.backendDOMNodeId && passwordNodeIds.has(node.backendDOMNodeId)) ||
          props.inputType === 'password' ||
          props.protected === true

        const elementId = `cdp:e${++seq}`
        const safeName = isPassword ? '' : String(node.name?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
        const safeVal = isPassword ? '' : String(node.value?.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)

        const flags = []
        if (props.focused) flags.push('focused')
        if (props.disabled) flags.push('disabled')
        if (props.checked === 'true' || props.checked === true) flags.push('checked')
        if (props.selected) flags.push('selected')
        if (props.editable) flags.push('editable')
        if (isPassword) flags.push('password')

        const actions = []
        if (node.backendDOMNodeId) {
          if (['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option'].includes(role)) {
            actions.push('click')
          }
          if (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(role) || props.editable) {
            actions.push('setValue', 'selectText')
          }
          actions.push('focus')
        }

        elements.set(elementId, {
          elementId,
          role,
          backendDOMNodeId: node.backendDOMNodeId ?? null,
          isPassword,
          actions,
        })

        const indent = '  '.repeat(Math.min(depth, 12))
        let line = `${indent}[${elementId}] ${role}`
        if (safeName) line += ` ${JSON.stringify(safeName)}`
        if (safeVal && safeVal !== safeName) line += ` value=${JSON.stringify(safeVal)}`
        if (flags.length > 0) line += ` (${flags.join(', ')})`
        if (details && actions.length > 0) line += ` actions=[${actions.join(',')}]`
        lines.push(line)
      }

      const childIds = node.childIds ?? []
      const nextDepth = ignored ? depth : depth + 1
      for (let i = childIds.length - 1; i >= 0; i--) {
        const child = byId.get(childIds[i])
        if (child) stack.push({ node: child, depth: nextDepth })
      }
    }

    this.snapshots.set(snapshotId, { elements })
    this.latestSnapshotId = snapshotId
    return {
      snapshotId,
      tree: lines.join('\n'),
      truncated,
      elementCount: elements.size,
    }
  }

  _requireElement(snapshotId, elementId) {
    const snap = this.snapshots.get(snapshotId)
    if (!snap || snapshotId !== this.latestSnapshotId) {
      throw new CdpError('STALE_SNAPSHOT', `Snapshot ${JSON.stringify(snapshotId)} is stale; read getState again`)
    }
    const el = snap.elements.get(elementId)
    if (!el) {
      throw new CdpError('ELEMENT_NOT_FOUND', `Element ${JSON.stringify(elementId)} not found in snapshot ${snapshotId}`)
    }
    return el
  }

  async _resolveRemoteObject(el) {
    if (!el.backendDOMNodeId) {
      throw new CdpError('ELEMENT_ACTION_UNAVAILABLE', `Element ${el.elementId} has no DOM backing node`)
    }
    const resolved = await this.client.send('DOM.resolveNode', { backendNodeId: el.backendDOMNodeId })
    if (!resolved?.object?.objectId) {
      throw new CdpError('STALE_SNAPSHOT', `DOM node for ${el.elementId} is no longer attached`)
    }
    return resolved.object.objectId
  }

  listActions(snapshotId, elementId) {
    const el = this._requireElement(snapshotId, elementId)
    return [...el.actions]
  }

  async _elementCenter(objectId) {
    const res = await this.client.send('Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        if (typeof this.scrollIntoView === 'function') this.scrollIntoView({ block: 'center', inline: 'center' });
        const r = this.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }`,
    })
    return res?.result?.value ?? null
  }

  async invokeElement(snapshotId, elementId) {
    const el = this._requireElement(snapshotId, elementId)
    if (!el.actions.includes('click') && !el.actions.includes('focus')) {
      return { dispatched: false, foregroundChanged: false }
    }
    const objectId = await this._resolveRemoteObject(el)
    const center = await this._elementCenter(objectId)
    if (center) {
      return this._withDomVerify(() =>
        this.client.dispatchClick(center.x, center.y, { button: 'left', clickCount: 1 }),
      )
    }
    return this._withDomVerify(() =>
      this.client.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function() { if (typeof this.click === "function") this.click(); else this.focus?.(); }',
      }),
    )
  }

  async performElementAction(snapshotId, elementId, action, argument) {
    const el = this._requireElement(snapshotId, elementId)
    const act = String(action).toLowerCase()
    if (act === 'click' || act === 'press' || act === 'activate') {
      return this.invokeElement(snapshotId, elementId)
    }
    if (act === 'setvalue' && argument !== undefined) {
      return this.setElementValue(snapshotId, elementId, argument)
    }
    if (act === 'focus') {
      const objectId = await this._resolveRemoteObject(el)
      await this.client.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function() { this.focus?.(); }',
      })
      return { dispatched: true, foregroundChanged: false }
    }
    throw new CdpError('ACTION_NOT_FOUND', `Unsupported CDP element action ${JSON.stringify(action)} on ${elementId}`)
  }

  async elementClick(snapshotId, elementId, { mouseButton = 'left', clickCount = 1, modifiers = [], holdMs = 0 } = {}) {
    const el = this._requireElement(snapshotId, elementId)
    const objectId = await this._resolveRemoteObject(el)
    const center = await this._elementCenter(objectId)
    if (!center) {
      throw new CdpError('ELEMENT_ACTION_UNAVAILABLE', `Element ${elementId} has no visible layout box`)
    }
    const modMask = modifiersToBitmask(modifiers)
    return this._withDomVerify(() =>
      this.client.dispatchClick(center.x, center.y, {
        button: mouseButton,
        clickCount,
        modifiers: modMask,
        holdMs,
      }),
    )
  }

  async elementHover(snapshotId, elementId) {
    const el = this._requireElement(snapshotId, elementId)
    const objectId = await this._resolveRemoteObject(el)
    const center = await this._elementCenter(objectId)
    if (!center) {
      throw new CdpError('ELEMENT_ACTION_UNAVAILABLE', `Element ${elementId} has no visible layout box`)
    }
    await this.client.dispatchMouseMove(center.x, center.y, 0)
    return {
      dispatched: true,
      foregroundChanged: false,
      hoverRoute: 'accessibility',
      systemPointerMoved: false,
    }
  }

  async setElementValue(snapshotId, elementId, value) {
    const el = this._requireElement(snapshotId, elementId)
    const objectId = await this._resolveRemoteObject(el)
    const strValue = value === null || value === undefined ? '' : String(value)
    return this._withDomVerify(async () => {
      const res = await this.client.send('Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: strValue }],
        returnByValue: true,
        functionDeclaration: `function(val) {
          this.focus?.();
          const tag = (this.tagName || '').toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA') {
            const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(this, val); else this.value = val;
            this.dispatchEvent(new Event('input', { bubbles: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          if (this.isContentEditable) {
            this.textContent = val;
            this.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
          }
          if (tag === 'SELECT') {
            this.value = val;
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          return false;
        }`,
      })
      if (res?.result?.value !== true) {
        throw new CdpError('ELEMENT_ACTION_UNAVAILABLE', `Element ${elementId} does not support setValue`)
      }
    })
  }

  async selectElementText(snapshotId, elementId, { text, prefix = '', suffix = '', selectionType = 'text' } = {}) {
    const el = this._requireElement(snapshotId, elementId)
    const objectId = await this._resolveRemoteObject(el)
    const res = await this.client.send('Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: String(text) }, { value: String(prefix) }, { value: String(suffix) }, { value: String(selectionType) }],
      returnByValue: true,
      functionDeclaration: `function(needle, prefix, suffix, selType) {
        const pattern = prefix + needle + suffix;
        if ('value' in this && typeof this.setSelectionRange === 'function') {
          const hay = String(this.value || '');
          const idx = hay.indexOf(pattern);
          if (idx < 0) return { ok: false, reason: 'not_found' };
          const start = idx + prefix.length;
          const end = start + needle.length;
          this.focus();
          if (selType === 'cursor_before') this.setSelectionRange(start, start);
          else if (selType === 'cursor_after') this.setSelectionRange(end, end);
          else this.setSelectionRange(start, end);
          return { ok: true };
        }
        const hay = this.textContent || '';
        const idx = hay.indexOf(pattern);
        if (idx < 0) return { ok: false, reason: 'not_found' };
        const start = idx + prefix.length;
        const end = start + needle.length;
        const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
        let offset = 0, sNode = null, sOff = 0, eNode = null, eOff = 0;
        let cur;
        while ((cur = walker.nextNode())) {
          const len = cur.nodeValue.length;
          if (!sNode && offset + len >= start) { sNode = cur; sOff = start - offset; }
          if (offset + len >= end) { eNode = cur; eOff = end - offset; break; }
          offset += len;
        }
        if (!sNode || !eNode) return { ok: false, reason: 'range_failed' };
        const range = document.createRange();
        if (selType === 'cursor_before') { range.setStart(sNode, sOff); range.collapse(true); }
        else if (selType === 'cursor_after') { range.setStart(eNode, eOff); range.collapse(true); }
        else { range.setStart(sNode, sOff); range.setEnd(eNode, eOff); }
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return { ok: true };
      }`,
    })
    if (res?.result?.value?.ok !== true) {
      throw new CdpError('TEXT_NOT_FOUND', `Text ${JSON.stringify(text)} not found in element ${elementId}`)
    }
    return { dispatched: true, foregroundChanged: false }
  }

  async close() {
    this.snapshots.clear()
    this.latestSnapshotId = null
    await this.client.close()
  }
}

/** 跨窗口管理与复用 CDP 会话的桥接器。 */
export class CdpBridge {
  constructor(options = {}) {
    const envPorts = (process.env.DSH_CUA_CDP_PORTS ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
    this.ports = options.ports?.length ? [...options.ports] : (envPorts.length ? envPorts : [9222, 9223])
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.sessionsByWindow = new Map() // windowId -> CdpSession
  }

  /**
   * 尝试为给定 X11 窗口解析一个存活的 CDP 会话；不满足条件或端口不可用时返回 null（绝不抛错）。
   * @param {{ windowId: number, pid?: number|null, appName?: string, title?: string, bounds?: object }} win
   */
  async resolveForWindow(win) {
    if (!win) return null
    const existing = this.sessionsByWindow.get(win.windowId)
    if (existing?.isOpen) {
      existing.bounds = win.bounds ?? existing.bounds
      return existing
    }
    if (existing) {
      this.sessionsByWindow.delete(win.windowId)
      await existing.close().catch(() => {})
    }

    const candidatePorts = []
    const pidPort = await findDebugPortForPid(win.pid)
    if (pidPort) candidatePorts.push(pidPort)
    if (await isChromiumWindow(win)) {
      for (const p of this.ports) {
        if (!candidatePorts.includes(p)) candidatePorts.push(p)
      }
    }
    if (candidatePorts.length === 0) return null

    for (const port of candidatePorts) {
      try {
        if (!(await hasDebugPort(port, 400))) continue
        const targets = await listTargets(port, 800)
        const target = matchTargetByTitle(targets, win.title)
        if (!target) continue
        const client = new CdpClient(this.timeoutMs)
        await client.connectTarget(target)
        const session = new CdpSession(client, {
          port,
          target,
          windowId: win.windowId,
          bounds: win.bounds ?? null,
        })
        this.sessionsByWindow.set(win.windowId, session)
        return session
      } catch {
        // 端口无权限/未开 --remote-allow-origins=* 等情况静默降级，交由 AT-SPI 或 X11 处理
      }
    }
    return null
  }

  /** 直接按端口连接（供独立测试或显式 CDP 调试使用）。 */
  async connectDirect(port, { title = '', urlSubstr = null, windowId = 1 } = {}) {
    const targets = await listTargets(port, 1500)
    let target = null
    if (urlSubstr) {
      target = targets.find((t) => (t.url ?? '').toLowerCase().includes(urlSubstr.toLowerCase())) ?? null
    }
    if (!target) target = matchTargetByTitle(targets, title) ?? targets[0]
    if (!target) throw new CdpError('CDP_NO_TARGET', `No page target found on port ${port}`)
    const client = new CdpClient(this.timeoutMs)
    await client.connectTarget(target)
    const session = new CdpSession(client, { port, target, windowId })
    this.sessionsByWindow.set(windowId, session)
    return session
  }

  /** 按 snapshotId 反查颁发它的 CDP 会话（供 Track 4 路由元素操作）。 */
  findSessionBySnapshot(snapshotId) {
    if (!snapshotId) return null
    for (const session of this.sessionsByWindow.values()) {
      if (session.isOpen && session.snapshots.has(snapshotId)) return session
    }
    return null
  }

  async close() {
    const all = [...this.sessionsByWindow.values()]
    this.sessionsByWindow.clear()
    await Promise.allSettled(all.map((s) => s.close()))
  }
}
