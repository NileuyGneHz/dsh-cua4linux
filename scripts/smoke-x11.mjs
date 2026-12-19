#!/usr/bin/env node
/**
 * 阶段 1 冒烟测试：连 X11 -> 列窗口 -> 选一个可见窗口截图 -> 校验 PNG IHDR 宽高 -> 写盘 -> 关闭。
 */
import { writeFile } from 'node:fs/promises'
import * as x11 from '../src/lib/x11.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

try {
  const screen = await x11.screenSize()
  console.log(`X11 connected: screen ${screen.width}x${screen.height}`)

  const windows = await x11.listWindows()
  console.log(`Visible windows: ${windows.length}`)
  if (windows.length === 0) {
    throw new Error('No visible X11 windows found')
  }

  const target = windows.find((w) => w.isOnScreen && w.bounds.width >= 50 && w.bounds.height >= 50) ?? windows[0]
  console.log(`Capturing window ${target.windowId} (${target.appName} — ${target.title}) bounds=${JSON.stringify(target.bounds)}`)

  const shot = await x11.screenshot(target.windowId)
  if (!shot.png.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Invalid PNG signature')
  }
  const ihdrWidth = shot.png.readUInt32BE(16)
  const ihdrHeight = shot.png.readUInt32BE(20)
  if (ihdrWidth !== shot.width || ihdrHeight !== shot.height) {
    throw new Error(`IHDR dimensions (${ihdrWidth}x${ihdrHeight}) disagree with capture (${shot.width}x${shot.height})`)
  }

  const outPath = '/tmp/dsh-cua-smoke.png'
  await writeFile(outPath, shot.png)
  console.log(`PNG OK: ${ihdrWidth}x${ihdrHeight}, ${shot.png.length} bytes -> ${outPath}`)
} finally {
  x11.close()
}
