/**
 * Linux X11 computer-use provider for `@deepseek-ai/dsh-cua` (v0.2.0).
 *
 * Supplies a three-tier non-intrusive Linux backend (`src/helper.mjs`):
 *   1. Browser CDP channel (`src/lib/cdp-bridge.js`) — zero physical pointer movement, background-safe.
 *   2. AT-SPI 2 accessibility engine (`src/lib/atspi-client.js`) — zero physical pointer semantic actions.
 *   3. X11 GetImage + XTEST + xclip (`src/lib/x11.js`, `src/lib/clipboard.js`) — fallback with pixel diff verify.
 *
 * Application authorization prompts, persistent/session grants, system-pointer
 * approval, coordinate conversion, screenshot admission, and audit logging are
 * delegated entirely to the official `@deepseek-ai/dsh-cua` shared layer.
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { CuaConfig, installCua } from '@deepseek-ai/dsh-cua'
import { COMMON_GUIDANCE } from '@deepseek-ai/dsh-cua/guidance'

const here = dirname(fileURLToPath(import.meta.url))

/** Resolved helper executable shipped beside this plugin. */
const HELPER_PATH = join(here, 'helper.mjs')

/** Exact capability set implemented by src/helper.mjs on Linux X11 (v0.2.0). */
const capabilities = {
  platform: 'linux',
  methods: [
    'getCapabilities',
    'listApps',
    'findApps',
    'getApp',
    'launchApp',
    'listWindows',
    'getState',
    'activate',
    'show',
    'screenshot',
    'listActions',
    'performAction',
    'invoke',
    'setValue',
    'selectText',
    'click',
    'mouseMove',
    'drag',
    'scroll',
    'pressKey',
    'sendKeyEvent',
    'typeText',
    'paste',
    'permissionStatus',
    'applicationIcons',
  ],
  appLevelAccessibility: false,
  keyboard: ['window'],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
  systemPointer: true,
}

/** Model-facing instructions built directly on official COMMON_GUIDANCE so withSystemPointerGuidance() matches hoverSignature. */
const guidance = `${COMMON_GUIDANCE}

Linux X11 provider notes:
- Routing order for non-intrusive control: (1) Chromium/Edge/Electron windows with an open --remote-debugging-port use CDP (zero physical mouse movement, background capture and Chinese text input without touching the clipboard); (2) native GTK/Qt/Firefox/LibreOffice windows use AT-SPI 2 for getAccessibilityTree, listActions, invoke, performAction, setValue, selectText, and element hover/click without moving the physical pointer; (3) coordinate fallback uses X11 GetImage + XTEST + xclip and reports post-action \`visual\` diff evidence.
- Element operations (elementId from getState) never silently fall back to physical pointer clicks. Password inputs are redacted from accessibility observations.
- Scroll follows the shared convention: positive deltaLinesY reveals content above; positive deltaLinesX reveals content left.
- Non-running desktop applications found via findApps can be selected with getApp and launched automatically after user consent.
- If the desktop is locked, sessionLocked is true and interactive calls return SESSION_LOCKED.`

/**
 * Build a channel factory bound to provider-level env overrides (`display`, `cdpPorts`, `axTimeoutMs`).
 */
function makeChannelFactory(providerConfig) {
  return function createChannel(_owner, nativeConfig) {
    const env = { ...process.env, DSH_CUA_HELPER: '1' }
    const targetDisplay = providerConfig.display || process.env.DSH_CUA_DISPLAY
    if (targetDisplay) env.DISPLAY = targetDisplay
    if (Array.isArray(providerConfig.cdpPorts) && providerConfig.cdpPorts.length > 0) {
      env.DSH_CUA_CDP_PORTS = providerConfig.cdpPorts.join(',')
    }
    if (Number.isFinite(nativeConfig.axTimeoutMs)) {
      env.DSH_CUA_AX_TIMEOUT_MS = String(nativeConfig.axTimeoutMs)
    }

    const child = spawn(process.execPath, [nativeConfig.helperPath ?? HELPER_PATH], {
      cwd: nativeConfig.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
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
        }, nativeConfig.graceMs).unref()
      },
      waitForClose() {
        closing ??= done.then(() => {}, () => {})
        return closing
      },
    }
  }
}

/**
 * Execution-scoped sendKeyEvent wrapper: ensures any key pressed down is released
 * if the tool execution aborts before a matching key-up arrives.
 */
async function sendKeyEvent(client, params, execution) {
  const signal = execution.signal
  const onAbort = () => {
    if (!client.disposed) {
      client.requestCleanup('releaseHeldKeys', {}).catch(() => {})
    }
  }
  if (params.direction === 'down') {
    signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await client.request('sendKeyEvent', params, signal, execution.callId)
  } finally {
    signal.removeEventListener('abort', onAbort)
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
 */
export const inject = ['computerUse', 'tools', 'systemPrompt', 'agents']

/** Validated configuration schema extending official CuaConfig with optional X11 display & CDP ports. */
export const Config = Schema.intersect([
  CuaConfig,
  Schema.object({
    display: Schema.string().description('Optional X11 DISPLAY override (e.g. ":99" for an isolated Xephyr/Xvfb desktop).'),
    cdpPorts: Schema.array(Schema.number().step(1).min(1).max(65535)).description('Optional DevTools ports probed for Chromium/Electron windows (default: [9222, 9223]).'),
  }),
])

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
    createChannel: makeChannelFactory(config),
    guidance,
    capabilities,
    permissionParameters,
    sendKeyEvent,
  })
  ctx.logger.info('cua-linux: registered Linux X11 computer-use provider (v0.2.0: CDP + AT-SPI 2 + X11)')
}
