/**
 * app-icons.js —— 提取窗口 _NET_WM_ICON 或 .desktop 对应 PNG 图标。
 *
 * 严格符合 @deepseek-ai/dsh-cua ApplicationIcon schema：
 *   - 长度 <= 65536 字符
 *   - /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { encodePNG } from './png.js'
import { listInstalledApps } from './desktop-apps.js'

const MAX_DATA_URI_LENGTH = 65_536
const DATA_URI_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/

const ICON_SIZES = ['48x48', '64x64', '32x32', '96x96', '128x128', '24x24', '22x22', '16x16']
const ICON_THEME_ROOTS = [
  join(homedir(), '.local', 'share', 'icons', 'hicolor'),
  '/usr/share/icons/hicolor',
]
const PIXMAP_DIRS = [
  '/usr/share/pixmaps',
]

function toValidDataUri(pngBuffer) {
  if (!pngBuffer || pngBuffer.length === 0) return undefined
  const uri = `data:image/png;base64,${pngBuffer.toString('base64')}`
  if (uri.length > MAX_DATA_URI_LENGTH) return undefined
  if (!DATA_URI_RE.test(uri)) return undefined
  return uri
}

function isPngBuffer(buf) {
  return (
    buf &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  )
}

function readIconFileAsDataUri(filePath) {
  if (!filePath || !filePath.toLowerCase().endsWith('.png')) return undefined
  try {
    if (!existsSync(filePath)) return undefined
    const buf = readFileSync(filePath)
    if (!isPngBuffer(buf)) return undefined
    return toValidDataUri(buf)
  } catch {
    return undefined
  }
}

/**
 * 读取 X11 窗口 _NET_WM_ICON 并编码为 PNG data URI。
 */
export async function getWindowIcon(wid, x11Backend) {
  if (!wid || !x11Backend || typeof x11Backend.getWindowIconRGBA !== 'function') {
    return undefined
  }
  try {
    const icon = await x11Backend.getWindowIconRGBA(wid)
    if (!icon || !icon.rgba || !icon.width || !icon.height) return undefined
    const png = encodePNG(icon.width, icon.height, icon.rgba)
    return toValidDataUri(png)
  } catch {
    return undefined
  }
}

/**
 * 为 .desktop 条目查找最合适的 PNG 图标并返回合法 data URI。
 */
export async function getIconForDesktopEntry(desktopEntry) {
  const iconName = desktopEntry?.iconName
  if (!iconName) return undefined

  if (isAbsolute(iconName)) {
    return readIconFileAsDataUri(iconName)
  }

  for (const size of ICON_SIZES) {
    for (const root of ICON_THEME_ROOTS) {
      const candidate = join(root, size, 'apps', `${iconName}.png`)
      const uri = readIconFileAsDataUri(candidate)
      if (uri) return uri
    }
  }

  for (const dir of PIXMAP_DIRS) {
    const candidate = join(dir, `${iconName}.png`)
    const uri = readIconFileAsDataUri(candidate)
    if (uri) return uri
  }

  return undefined
}

/**
 * 按路径批量获取图标映射 Record<path, dataUri>（供 applicationIcons 使用）。
 */
export async function getIconsByPaths(paths = []) {
  const result = {}
  if (!Array.isArray(paths) || paths.length === 0) return result

  const installed = await listInstalledApps()
  for (const p of paths) {
    if (!p || typeof p !== 'string') continue
    let uri
    if (p.toLowerCase().endsWith('.png')) {
      uri = readIconFileAsDataUri(p)
    }
    if (!uri) {
      const entry = installed.find(
        (e) =>
          e.desktopFile === p ||
          e.execPath === p ||
          e.id === p ||
          e.displayName === p,
      )
      if (entry) {
        uri = await getIconForDesktopEntry(entry)
      }
    }
    if (uri) {
      result[p] = uri
    }
  }
  return result
}
