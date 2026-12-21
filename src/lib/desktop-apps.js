/**
 * desktop-apps.js —— 扫描并解析 XDG .desktop 应用清单，支持查找与启动。
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'

const CACHE_TTL_MS = 30_000
const DESKTOP_DIRS = [
  join(homedir(), '.local', 'share', 'applications'),
  '/usr/share/applications',
]

let cachedApps = null
let cachedAt = 0

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Resolve executable name to an absolute path using PATH if needed.
 */
function resolveExecutablePath(token) {
  if (!token) return ''
  const cleaned = token.replace(/^["']|["']$/g, '').trim()
  if (!cleaned) return ''
  if (isAbsolute(cleaned)) return cleaned
  const pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin'
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue
    const candidate = join(dir, cleaned)
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate
      }
    } catch { /* ignore */ }
  }
  return cleaned
}

/**
 * Tokenize an Exec= line while respecting quotes.
 */
function parseExecTokens(execLine) {
  const tokens = []
  let current = ''
  let quote = null
  let escaped = false
  for (const ch of String(execLine || '')) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function stripFieldCodes(tokens) {
  const fieldRe = /^%[fFuUdDnNickvm]$/
  return tokens.filter((t) => !fieldRe.test(t))
}

function parseDesktopFile(filePath) {
  let content
  try {
    content = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  let inDesktopEntry = false
  const fields = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inDesktopEntry = line === '[Desktop Entry]'
      continue
    }
    if (!inDesktopEntry) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (!(key in fields)) fields[key] = val
  }

  if (fields.Type && fields.Type !== 'Application') return null
  if (String(fields.NoDisplay).toLowerCase() === 'true') return null
  if (String(fields.Hidden).toLowerCase() === 'true') return null
  if (!fields.Name || !fields.Exec) return null

  const tokens = parseExecTokens(fields.Exec)
  if (tokens.length === 0) return null
  // Handle `env KEY=VAL cmd ...` prefix cleanly
  let cmdIndex = 0
  if (tokens[0] === 'env' || basename(tokens[0]) === 'env') {
    cmdIndex = 1
    while (cmdIndex < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIndex])) {
      cmdIndex++
    }
  }
  const execToken = tokens[cmdIndex] || tokens[0]
  const execPath = resolveExecutablePath(execToken)
  const id = basename(filePath, '.desktop')

  return {
    id,
    desktopFile: filePath,
    displayName: fields.Name,
    genericName: fields.GenericName || '',
    exec: fields.Exec,
    execPath,
    iconName: fields.Icon || '',
    wmClass: fields.StartupWMClass || '',
  }
}

/**
 * 列出所有已安装的可见 .desktop 应用（30 秒内存缓存）。
 * 用户级 ~/.local/share/applications 覆盖同名系统级条目。
 */
export async function listInstalledApps({ forceRefresh = false } = {}) {
  const now = Date.now()
  if (!forceRefresh && cachedApps && now - cachedAt < CACHE_TTL_MS) {
    return cachedApps
  }

  const byId = new Map()
  for (const dir of DESKTOP_DIRS) {
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const file of entries) {
      if (!file.endsWith('.desktop')) continue
      const fullPath = join(dir, file)
      const parsed = parseDesktopFile(fullPath)
      if (!parsed) continue
      if (!byId.has(parsed.id)) {
        byId.set(parsed.id, parsed)
      }
    }
  }

  cachedApps = [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName))
  cachedAt = now
  return cachedApps
}

function scoreMatch(needle, fields) {
  if (!needle) return 1
  let best = 0
  for (const raw of fields) {
    if (!raw) continue
    const text = String(raw).toLowerCase()
    if (text === needle) best = Math.max(best, 100)
    else if (text.startsWith(needle)) best = Math.max(best, 75)
    else if (text.includes(needle)) best = Math.max(best, 50)
  }
  return best
}

/**
 * 同时搜索运行中窗口与未运行的 .desktop 应用，返回符合 FoundAppsResult 的条目列表。
 */
export async function findApps(query, runningWindows = [], maxMatches = 20) {
  const needle = String(query ?? '').trim().toLowerCase()
  const installed = await listInstalledApps()
  const matches = []
  const seenIds = new Set()

  // 1. Running windows first
  for (const win of runningWindows || []) {
    const appName = win.appName || ''
    const title = win.title || ''
    const pid = win.pid ?? null
    const winId = win.windowId ?? null
    const sc = scoreMatch(needle, [appName, title])
    if (sc === 0) continue

    const linkedDesktop = installed.find((entry) => {
      const a = appName.toLowerCase()
      return (
        (entry.wmClass && entry.wmClass.toLowerCase() === a) ||
        entry.id.toLowerCase() === a ||
        entry.displayName.toLowerCase() === a ||
        (entry.execPath && basename(entry.execPath).toLowerCase() === a)
      )
    })

    const id = linkedDesktop?.id || `win:${winId ?? appName}`
    if (seenIds.has(id)) continue
    seenIds.add(id)

    matches.push({
      score: sc + 10, // slightly boost running apps
      item: {
        id,
        displayName: linkedDesktop?.displayName || appName || title || id,
        path: linkedDesktop?.desktopFile || linkedDesktop?.execPath || appName || title,
        isRunning: true,
        ...(pid !== null ? { pid } : {}),
      },
    })
  }

  // 2. Installed (not yet matched as running)
  for (const entry of installed) {
    if (seenIds.has(entry.id)) continue
    const sc = scoreMatch(needle, [
      entry.id,
      entry.displayName,
      entry.genericName,
      entry.wmClass,
      basename(entry.execPath || ''),
    ])
    if (sc === 0) continue
    seenIds.add(entry.id)
    matches.push({
      score: sc,
      item: {
        id: entry.id,
        displayName: entry.displayName,
        path: entry.desktopFile,
        isRunning: false,
      },
    })
  }

  matches.sort((a, b) => b.score - a.score || a.item.displayName.localeCompare(b.item.displayName))
  return matches.slice(0, Math.max(1, maxMatches)).map((m) => m.item)
}

/**
 * 解析未运行但已安装的 .desktop 应用为 launch handle 与授权对象。
 */
export async function resolveInstalledApp(selector) {
  const needle = String(selector ?? '').trim().toLowerCase()
  if (!needle) return null
  const installed = await listInstalledApps()

  let best = null
  let bestScore = 0
  for (const entry of installed) {
    const sc = scoreMatch(needle, [
      entry.id,
      entry.displayName,
      entry.wmClass,
      entry.desktopFile,
      entry.execPath,
      basename(entry.execPath || ''),
    ])
    if (sc > bestScore) {
      bestScore = sc
      best = entry
    }
  }
  if (!best || bestScore === 0) return null

  const execPath = best.execPath || best.desktopFile
  const authId = createHash('sha256').update(`linux-exe:${execPath}`).digest('hex')
  return {
    appHandle: `launch:${best.id}`,
    name: best.displayName,
    running: false,
    authorization: {
      id: authId,
      name: best.displayName,
      executablePath: execPath,
      persistable: true,
    },
    desktopEntry: best,
  }
}

/**
 * 清理 %u/%U/%f/%F 等字段占位符后 detached spawn，并轮询等待新窗口出现。
 */
export async function launchDesktopApp(desktopEntry, x11Backend, { timeoutMs = 15_000 } = {}) {
  if (!desktopEntry || !desktopEntry.exec) {
    throw new Error('launchDesktopApp requires a valid desktopEntry with exec')
  }
  const rawTokens = parseExecTokens(desktopEntry.exec)
  const cleanTokens = stripFieldCodes(rawTokens)
  if (cleanTokens.length === 0) {
    throw new Error(`Desktop entry ${desktopEntry.id} has empty Exec after stripping field codes`)
  }

  const beforeWindows = await x11Backend.listWindows()
  const beforeIds = new Set(beforeWindows.map((w) => w.windowId))

  const [cmd, ...args] = cleanTokens
  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  })
  const spawnedPid = child.pid
  child.unref()

  const deadline = Date.now() + timeoutMs
  const targetHints = [
    desktopEntry.wmClass,
    desktopEntry.displayName,
    desktopEntry.id,
    basename(desktopEntry.execPath || ''),
  ]
    .filter(Boolean)
    .map((s) => s.toLowerCase())

  while (Date.now() < deadline) {
    await sleep(250)
    const windows = await x11Backend.listWindows()
    const fresh = windows.filter((w) => !beforeIds.has(w.windowId))
    if (fresh.length === 0) continue

    const matched =
      fresh.find((w) => w.pid === spawnedPid) ||
      fresh.find((w) => {
        const name = (w.appName || '').toLowerCase()
        const title = (w.title || '').toLowerCase()
        return targetHints.some((h) => name.includes(h) || h.includes(name) || title.includes(h))
      }) ||
      fresh[0]

    return {
      pid: matched.pid ?? spawnedPid ?? null,
      windowId: matched.windowId,
      appName: matched.appName || desktopEntry.displayName,
    }
  }

  throw new Error(`Timed out waiting for window of ${desktopEntry.displayName} after ${timeoutMs}ms`)
}
