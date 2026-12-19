/**
 * Linux X11 computer-use provider for `@deepseek-ai/dsh-cua`.
 *
 * Supplies the Linux X11 backend (`src/helper.mjs`, backed by pure-JS X11
 * GetImage + XTEST, xclip clipboard handshaking for Unicode, and RGBA pixel
 * diff verification) while delegating tool registration, application consent
 * prompts, persistent/session grants, system-pointer approval, coordinate
 * conversion, screenshot validation, and audit logging to `@deepseek-ai/dsh-cua`.
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { CuaConfig, installCua } from '@deepseek-ai/dsh-cua'

const here = dirname(fileURLToPath(import.meta.url))

/** Resolved helper executable shipped beside this plugin. */
const HELPER_PATH = join(here, 'helper.mjs')

/** Exact capability set implemented by src/helper.mjs on Linux X11. */
const capabilities = {
  platform: 'linux',
  methods: [
    'getCapabilities',
    'listApps',
    'findApps',
    'getApp',
    'listWindows',
    'getState',
    'activate',
    'show',
    'screenshot',
    'click',
    'mouseMove',
    'drag',
    'scroll',
    'pressKey',
    'sendKeyEvent',
    'typeText',
    'paste',
    'permissionStatus',
  ],
  appLevelAccessibility: false,
  keyboard: ['window'],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
  systemPointer: true,
}

/** Model-facing instructions for Linux/X11 computer use. */
const guidance = `Linux/X11 computer use through pure X11 (GetImage + XTEST) and clipboard handshaking.

Coordinates are pixels inside the latest screenshot of the target window. Always
capture a fresh screenshot before coordinate input, and inspect the post-action
\`visual\` report (or take a follow-up screenshot) because Linux has no uniform
accessibility tree here.

Workflow:
1. Call listApps or findApps to discover running applications.
2. Call getApp with the app name, title, pid, or windowId to obtain an authorized appHandle.
3. Call listWindows({ appHandle }) to find the target windowId and bounds.
4. Call screenshot({ appHandle, windowId }) to capture the window; note pixelWidth/pixelHeight.
5. Call click / drag / scroll / typeText / paste / pressKey / sendKeyEvent with that appHandle and windowId.
6. Check \`visual.changed\` in the action result and re-screenshot when verifying UI state.

Linux X11 has no accessibility tree here: getAccessibilityTree, listActions,
performAction, invoke, setValue and selectText return UNSUPPORTED. Prefer
screenshot pixel coordinates, pressKey shortcuts, and typeText (ASCII uses XTEST,
non-ASCII/CJK uses xclip clipboard paste with restoration).

Input activates the target window via EWMH _NET_ACTIVE_WINDOW first, which brings
the window to the foreground. mouseMove requires explicit { useSystemPointer: true }
and session approval when enabled. Never type credentials or destructive commands
unless explicitly asked by the user.`

/**
 * Spawn the helper as one agent's private NDJSON stdio channel.
 * The shared @deepseek-ai/dsh-cua layer owns framing, deadlines, and cancellation.
 */
function createChannel(_owner, config) {
  const child = spawn(process.execPath, [config.helperPath ?? HELPER_PATH], {
    cwd: config.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, DSH_CUA_HELPER: '1' },
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split('\n')) {
      if (line.trim() !== '') process.stderr.write(`[cua-linux] ${line}\n`)
    }
  })

  const done = new Promise((resolve, reject) => {
    child.once('error', (error) => reject(error))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })

  let closing

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    done,
    close() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin.end()
      // A helper that ignores EOF must not outlive the session.
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, config.graceMs).unref()
    },
    waitForClose() {
      closing ??= done.then(() => {}, () => {})
      return closing
    },
  }
}

/** Linux has no macOS-style per-permission privacy dialogs. */
function permissionParameters() {
  return { platform: 'linux' }
}

export const name = 'cua-linux'

/**
 * Services required unconditionally by installCua.
 *
 * Do NOT add `logger` here. `ctx.logger` is a built-in callable on every Cordis
 * Context (`ctx.logger(name)`), not a service registered through
 * `ctx.reflect.provide()`, so `ctx.get('logger')` is always `undefined`. Listing
 * it in `inject` makes Cordis park this plugin forever at
 * `pending (waiting for service: logger)`, and the `cua` tool never registers.
 * Access it as `ctx.logger.info(...)` / `ctx.logger('name').info(...)` instead.
 */
export const inject = ['computerUse', 'tools', 'systemPrompt', 'agents']

/** Validated configuration schema reused directly from @deepseek-ai/dsh-cua. */
export const Config = CuaConfig

/**
 * Mount the Linux X11 CUA provider.
 * Note: installCua() itself reserves the exclusive `ctx.computerUse` slot;
 * do NOT call `ctx.computerUse.register()` manually here.
 */
export function apply(ctx, config) {
  if (process.platform !== 'linux') {
    ctx.logger.info(`cua-linux: skipping on ${process.platform}; this provider serves Linux X11 hosts only`)
    return
  }
  installCua(ctx, config, {
    helperPath: config.helperPath ?? HELPER_PATH,
    createChannel,
    guidance,
    capabilities,
    permissionParameters,
  })
  ctx.logger.info('cua-linux: registered Linux X11 computer-use provider')
}
