/**
 * clipboard.js —— 基于 xclip 的安全剪贴板读写与中文/Unicode 粘贴握手。
 *
 * 注意：xclip -i 会 fork 子进程常驻以响应 X11 SelectionRequest。
 * 因此 spawn 时必须把 stdout 设为 'ignore'（绝不能保留打开的 pipe），
 * 否则父进程等待 close 会永久挂起。
 */
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class ClipboardError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
    this.name = 'ClipboardError'
  }
}

let cachedXclipPath = null

/** 定位 xclip：支持环境变量、~/.local/bin/xclip 及系统 PATH。 */
export function resolveXclip() {
  if (cachedXclipPath) return cachedXclipPath
  const candidates = [
    process.env.DSH_CUA_XCLIP,
    join(homedir(), '.local', 'bin', 'xclip'),
    '/usr/bin/xclip',
    '/usr/local/bin/xclip',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      cachedXclipPath = candidate
      return candidate
    } catch { /* try next */ }
  }
  return 'xclip'
}

/** 读取当前剪贴板文本；剪贴板为空或不可读时返回 null。 */
export function readClipboard(timeoutMs = 1000, { format = 'text' } = {}) {
  const xclip = resolveXclip()
  const args = format === 'html'
    ? ['-selection', 'clipboard', '-t', 'text/html', '-o']
    : ['-selection', 'clipboard', '-o']
  return new Promise((resolve) => {
    execFile(
      xclip,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        resolve(stdout)
      },
    )
  })
}

/** 将 UTF-8 文本或 HTML 写入 X11 clipboard。 */
export function writeClipboard(text, timeoutMs = 1500, { format = 'text' } = {}) {
  const xclip = resolveXclip()
  const args = format === 'html'
    ? ['-selection', 'clipboard', '-t', 'text/html', '-i']
    : ['-selection', 'clipboard', '-i']
  return new Promise((resolve, reject) => {
    let settled = false
    // xclip -i forks a background daemon to serve SelectionRequest; both stdout
    // and stderr MUST be 'ignore' so the daemon never inherits open parent pipes.
    const child = spawn(xclip, args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: process.env,
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      reject(new ClipboardError('CLIPBOARD_TIMEOUT', `xclip write exceeded ${timeoutMs}ms`))
    }, timeoutMs)

    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error.code === 'ENOENT') {
        reject(new ClipboardError('CLIPBOARD_UNAVAILABLE', 'xclip is not installed or not executable; required for Unicode/clipboard input'))
      } else {
        reject(new ClipboardError('CLIPBOARD_FAILED', `xclip failed: ${error.message}`))
      }
    })

    child.once('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve()
      } else {
        reject(new ClipboardError('CLIPBOARD_FAILED', `xclip exited with code ${code}`))
      }
    })

    child.stdin.end(Buffer.from(String(text), 'utf8'))
  })
}

/**
 * 剪贴板握手输入：保存原剪贴板 -> 写入文本 -> 置顶窗口并发送 Ctrl+V -> 等待接收 -> 恢复原剪贴板。
 * @param {number} wid
 * @param {string} text
 * @param {{ ensureOnTop: Function, pressKey: Function }} x11Backend
 * @param {{ settleMs?: number, readTimeoutMs?: number, maxBytes?: number }} [options]
 */
export async function pasteViaClipboard(wid, text, x11Backend, options = {}) {
  const payload = String(text)
  const format = options.format ?? 'text'
  const readTimeoutMs = options.readTimeoutMs ?? 1000
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024
  if (Buffer.byteLength(payload, 'utf8') > maxBytes) {
    throw new ClipboardError('CLIPBOARD_LIMIT', `Paste text exceeds maxClipboardBytes (${maxBytes})`)
  }
  const previous = await readClipboard(readTimeoutMs)
  await writeClipboard(payload, 1500, { format })
  try {
    await x11Backend.ensureOnTop(wid)
    await x11Backend.pressKey('ctrl+v', wid)
    // 给目标应用时间异步完成 X11 SelectionRequest 读取后再恢复原剪贴板
    await sleep(options.settleMs ?? 140)
  } finally {
    if (previous !== null) {
      // 防覆盖竞争保护：仅当期间剪贴板仍为我们写入的 payload 时才恢复 previous
      const current = await readClipboard(readTimeoutMs, { format })
      if (current === payload) {
        await writeClipboard(previous).catch(() => {})
      }
    }
  }
}
