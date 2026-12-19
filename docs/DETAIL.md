# Linux X11 Computer Use (`dsh-cua-linux`)

Provides the Linux X11 native backend for `@deepseek-ai/dsh-cua`. All application authorization prompts, session/persistent grants, system-pointer approval, coordinate conversion, and screenshot validation are handled by the official `@deepseek-ai/dsh-cua` shared layer.

## Capabilities

- Application discovery (`listApps`, `findApps`, `getApp`) with per-application authorization via DSH prompts
- Window enumeration (`listWindows`, `getState`) and window activation (`activate`, `show`)
- Compositor-safe PNG window capture via X11 root `GetImage` cropping (`screenshot`)
- XTEST pointer & keyboard input (`click`, `drag`, `scroll`, `mouseMove`, `pressKey`, `sendKeyEvent`)
- ASCII fast-path typing plus `xclip`-backed Unicode/CJK input with clipboard restoration (`typeText`, `paste`)
- Post-action RGBA pixel diff verification reporting whether the window visually changed

## Limitations

- X11 sessions only (`DISPLAY` must be set); native Wayland sessions return `WAYLAND_UNSUPPORTED`.
- No accessibility tree: `getAccessibilityTree`, `listActions`, `performAction`, `invoke`, `setValue`, and `selectText` return `UNSUPPORTED`.
- Moving the physical pointer via `mouseMove` requires `useSystemPointer: true` and session-level approval when `requireSystemPointerApproval` is enabled.
