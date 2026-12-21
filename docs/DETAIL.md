# Linux X11 Computer Use (`dsh-cua-linux` v0.2.0)

Full-parity Linux X11 native backend for `@deepseek-ai/dsh-cua`. All application authorization prompts, session/persistent grants, system-pointer approval, coordinate conversion, screenshot validation, and audit logging are delegated to the official `@deepseek-ai/dsh-cua` shared layer.

## Three-Tier Non-Intrusive Architecture

1. **Browser CDP channel** (Chromium / Edge / Electron with `--remote-debugging-port`): zero physical pointer movement, background occlusion-free screenshots, direct Unicode `Input.insertText` without touching the clipboard, DOM mutation verification, and web AX tree with `<input type="password">` redaction.
2. **AT-SPI 2 accessibility engine** (GTK / Qt / Firefox / LibreOffice / native Linux desktop apps): persistent Python GI daemon providing `getAccessibilityTree` (`getState.tree`), `listActions`, `invoke`, `performAction`, `setValue`, `selectText`, and zero-pointer `click`/`mouseMove` by `elementId`, with strict `PASSWORD_TEXT` redaction and `STALE_SNAPSHOT` enforcement.
3. **X11 GetImage + XTEST + xclip fallback**: compositor-safe root-cropped screenshots, XTEST input with keymap lookup and held-key cleanup, clipboard-restoring Unicode/HTML paste with race protection, and post-action RGBA pixel diff verification.

## Additional Capabilities

- Offline `.desktop` application discovery (`findApps` with `isRunning: false`) and consent-gated `launchApp`.
- Native application icons from `_NET_WM_ICON` and icon themes (`getApp.applicationIcon`, `applicationIcons`).
- Desktop lock-screen guard (`sessionLocked` / `SESSION_LOCKED` via GNOME ScreenSaver D-Bus & `loginctl`).
- Optional `display` config override (e.g. `":99"`) to isolate CUA inside a virtual `Xephyr`/`Xvfb` desktop.

## Known Boundaries

- X11 sessions only (`DISPLAY` must be set); native Wayland sessions return `WAYLAND_UNSUPPORTED`.
- Web UI `cuaAccess.systemStatus()` in `@deepseek-ai/dsh-cua@0.2.2-rc.5` hardcodes `darwin | win32` upstream; TUI/agent `cua` tools and authorization prompts are unaffected.
