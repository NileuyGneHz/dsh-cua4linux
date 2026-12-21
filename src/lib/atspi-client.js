/**
 * atspi-client.js —— AT-SPI 2 常驻 Python NDJSON 守护进程客户端。
 *
 * 严格遵循 HELIUM-HANDOFF.md §1.2 导出的 AtspiClient 接口签名。
 * 日志只输出到 stderr，绝不污染 stdio/MCP 通道。
 */
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const DAEMON_PATH = join(here, 'atspi-daemon.py')

export class AtspiError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'AtspiError'
  }
}

export class AtspiClient {
  constructor(options = {}) {
    this.pythonPath = options.pythonPath ?? 'python3'
    this.timeoutMs = options.timeoutMs ?? 3000
    this._proc = null
    this._buf = ''
    this._seq = 0
    this._pending = new Map()
    this._availableCache = null
    // Client-side snapshot ownership tracking for hasSnapshot(snapshotId)
    this._snapshots = new Map() // snapshotId -> { appKey, windowId }
    this._closing = false
  }

  async isAvailable() {
    if (this._availableCache !== null) return this._availableCache
    return new Promise((resolve) => {
      execFile(
        this.pythonPath,
        [
          '-c',
          'import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi; Atspi.init(); assert Atspi.get_desktop(0) is not None',
        ],
        { timeout: this.timeoutMs, env: process.env },
        (error) => {
          this._availableCache = !error
          resolve(this._availableCache)
        },
      )
    })
  }

  _ensureProcess() {
    if (this._proc && !this._proc.killed && this._proc.exitCode === null) {
      return this._proc
    }
    this._closing = false
    const child = spawn(this.pythonPath, ['-u', DAEMON_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this._buf += chunk
      let idx = this._buf.indexOf('\n')
      while (idx >= 0) {
        const line = this._buf.slice(0, idx).trim()
        this._buf = this._buf.slice(idx + 1)
        if (line) {
          this._handleLine(line)
        }
        idx = this._buf.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk)
    })

    const onExit = (code, signal) => {
      if (this._proc === child) {
        this._proc = null
      }
      this._buf = ''
      const err = new AtspiError(
        'ATSPI_EXITED',
        `AT-SPI daemon exited unexpectedly (code=${code}, signal=${signal})`,
      )
      for (const entry of this._pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      this._pending.clear()
      if (!this._closing) {
        this._snapshots.clear()
      }
    }

    child.once('exit', onExit)
    child.once('error', (error) => {
      if (this._proc === child) {
        this._proc = null
      }
      const err = new AtspiError('ATSPI_UNAVAILABLE', `Failed to start AT-SPI daemon: ${error.message}`)
      for (const entry of this._pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      this._pending.clear()
    })

    this._proc = child
    return child
  }

  _handleLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      process.stderr.write(`[atspi-client] Invalid NDJSON from daemon: ${line}\n`)
      return
    }
    const entry = this._pending.get(msg.id)
    if (!entry) return
    this._pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) {
      entry.reject(new AtspiError(msg.error.code || 'ATSPI_ERROR', msg.error.message || 'AT-SPI error'))
    } else {
      entry.resolve(msg.result)
    }
  }

  _request(method, params = {}) {
    const proc = this._ensureProcess()
    const id = `atspi-${++this._seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return
        this._pending.delete(id)
        reject(new AtspiError('ATSPI_TIMEOUT', `AT-SPI request ${method} timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this._pending.set(id, { resolve, reject, timer })
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  async observe(params) {
    const result = await this._request('observe', params)
    const appKey = params?.appKey ?? null
    const windowId = params?.window?.windowId ?? null
    for (const [sid, meta] of this._snapshots.entries()) {
      if (appKey !== null && meta.appKey === appKey) {
        this._snapshots.delete(sid)
      } else if (appKey === null && windowId !== null && meta.windowId === windowId) {
        this._snapshots.delete(sid)
      }
    }
    if (result?.snapshotId) {
      this._snapshots.set(result.snapshotId, { appKey, windowId })
    }
    return result
  }

  async listActions(snapshotId, elementId) {
    const result = await this._request('listActions', { snapshotId, elementId })
    return result.actions
  }

  async invoke(snapshotId, elementId) {
    return this._request('invoke', { snapshotId, elementId })
  }

  async performAction(snapshotId, elementId, action, argument) {
    return this._request('performAction', { snapshotId, elementId, action, argument })
  }

  async setValue(snapshotId, elementId, value) {
    return this._request('setValue', { snapshotId, elementId, value })
  }

  async selectText(snapshotId, elementId, opts = {}) {
    return this._request('selectText', { snapshotId, elementId, ...opts })
  }

  async elementHover(snapshotId, elementId) {
    return this._request('elementHover', { snapshotId, elementId })
  }

  async elementClick(snapshotId, elementId, opts = {}) {
    return this._request('elementClick', { snapshotId, elementId, ...opts })
  }

  hasSnapshot(snapshotId) {
    return this._snapshots.has(snapshotId)
  }

  async close() {
    this._closing = true
    const proc = this._proc
    this._proc = null
    this._snapshots.clear()
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new AtspiError('ATSPI_CLOSED', 'AT-SPI client closed'))
    }
    this._pending.clear()
    if (!proc || proc.exitCode !== null) return
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGTERM') } catch {}
        resolve()
      }, 1500)
      proc.once('exit', () => {
        clearTimeout(killTimer)
        resolve()
      })
      try {
        proc.stdin.end()
      } catch {
        clearTimeout(killTimer)
        resolve()
      }
    })
  }
}
