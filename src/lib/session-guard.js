/**
 * session-guard.js —— 检测桌面会话是否锁屏。
 * 优先走 gdbus org.gnome.ScreenSaver.GetActive，回退 loginctl LockedHint。
 */
import { execFile } from 'node:child_process'

function execFileAsync(cmd, args, timeout = 1500) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      resolve(stdout)
    })
  })
}

/**
 * 检测当前会话锁屏状态。
 * @returns {Promise<boolean | null>} true=已锁屏，false=未锁屏，null=无法检测
 */
export async function isSessionLocked() {
  // 1. Prefer GNOME ScreenSaver D-Bus
  const gdbusOut = await execFileAsync('gdbus', [
    'call',
    '--session',
    '--dest',
    'org.gnome.ScreenSaver',
    '--object-path',
    '/org/gnome/ScreenSaver',
    '--method',
    'org.gnome.ScreenSaver.GetActive',
  ])
  if (gdbusOut !== null) {
    if (gdbusOut.includes('(true,')) return true
    if (gdbusOut.includes('(false,')) return false
  }

  // 2. Fallback: loginctl show-session <id> -p LockedHint
  const sessionId = process.env.XDG_SESSION_ID
  if (sessionId) {
    const out = await execFileAsync('loginctl', ['show-session', sessionId, '-p', 'LockedHint', '--value'])
    if (out !== null) {
      const val = out.trim().toLowerCase()
      if (val === 'yes' || val === 'true') return true
      if (val === 'no' || val === 'false') return false
    }
  }

  return null
}

/**
 * 若当前会话已锁屏，则抛出带 code: 'SESSION_LOCKED' 的错误。
 */
export async function assertSessionUnlocked() {
  const locked = await isSessionLocked()
  if (locked === true) {
    const err = new Error('Desktop session is locked; unlock the screen before running GUI automation.')
    err.code = 'SESSION_LOCKED'
    throw err
  }
}
