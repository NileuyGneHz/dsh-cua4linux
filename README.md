![dsh-cua4linux](./docs/banner.jpg)

# `dsh-cua-linux` (`dsh-cua4linux`)

DeepSeek Harness（DSH `0.2.2-rc.5+`）的 **Linux X11 Computer Use** 原生 Provider 插件（`v0.2.0`）。

官方 `@deepseek-ai/dsh-cua-bundle` 仅内置 macOS（以及 `0.2.3+` 的 Windows）原生实现，缺失 Linux 后端。本插件**完全复用官方共享层** `@deepseek-ai/dsh-cua`（工具注册、应用级授权弹窗、会话/持久化许可存储、系统指针审批、坐标换算、图片入库校验与审计）与 `@deepseek-ai/dsh-computer-use`（独占 provider 槽位），并在 Linux X11 上补齐与官方等价的三层非抢占式桌面操控能力。

---

## 1. 架构概览：三层无指针优先路由

```text
@deepseek-ai/dsh-cua (官方共享层: 授权弹窗 / 指针审批 / 坐标映射 / 截图校验)
        │  NDJSON stdio + diagnostic stream + cancel
        ▼
src/helper.mjs (Linux Native Helper)
  ├── Tier 1 · Browser CDP 通道 (src/lib/cdp.js + cdp-bridge.js)
  │     Chromium / Edge / Electron 开启 --remote-debugging-port 时自动接管
  │     → 零物理指针移动、窗口被遮挡可截可点、Unicode 中文直写不碰剪贴板、DOM 突变校验、网页 AX 树
  │
  ├── Tier 2 · AT-SPI 2 无障碍引擎 (src/lib/atspi-client.js + atspi-daemon.py)
  │     常驻 Python GI 守护进程，覆盖 GTK / Qt / Firefox / LibreOffice / 原生桌面软件
  │     → 零物理指针移动、后台触发语义动作、结构化控件树、密码框严格脱敏、STALE_SNAPSHOT
  │
  └── Tier 3 · X11 XTEST + GetImage + xclip 兜底 (src/lib/x11.js + png.js + clipboard.js + verify.js)
        纯 JS X11 协议（无 xdotool / ImageMagick 依赖），覆盖自绘 Canvas 等任意 X11 窗口
        → Root GetImage 裁剪防黑图、动态键盘布局映射、HTML/UTF-8 剪贴板握手与竞争防覆盖、动作后 RGBA 像素 diff
```

此外支持可选配置 `display: ":99"`（或环境变量 `DSH_CUA_DISPLAY=:99`），一键将所有 X11 操作隔离到 `Xephyr` / `Xvfb` 虚拟画中画桌面，实现 **100% 物理键鼠与剪贴板隔离**。

---

## 2. 与官方 `@deepseek-ai/dsh-cua` 插件的详尽对齐说明

下表逐项对照 `@deepseek-ai/dsh-cua@0.2.2-rc.5`（`lib/types/protocol.d.ts`、`lib/guidance.js`、`lib/index.js`）的完整契约与行为规范。

### 2.1 协议方法逐项对齐矩阵（25/25 核心方法全覆盖）

| 分类 | Method | 官方契约要求 | `dsh-cua-linux` v0.2.0 对齐实现 | 是否动物理指针 |
|---|---|---|---|---|
| **能力与环境** | `getCapabilities` | 返回 `platform`/`permissions`/`systemPointer`/`keyboard`/`sessionLocked`/`methods`/`coordinateSpace`/`browser` | 实测 X11 环境、AT-SPI 可用性与 `sessionLocked` 锁屏状态；原生 Wayland 报 `WAYLAND_UNSUPPORTED`，无 `DISPLAY` 报 `X11_UNAVAILABLE` | 否 |
| **应用发现** | `listApps` | `AppsResult`: `{ pid, name, bundleId? }[]` | 枚举当前有可见 X11 窗口的运行中进程（按 `pid` 去重） | 否 |
| **应用检索** | `findApps` | `FoundAppsResult`: 同时返回运行中（`isRunning: true, pid`）与已安装未运行（`isRunning: false`） | 合并运行中 X11 窗口与 `/usr/share/applications` + `~/.local/share/applications` `.desktop` 清单（30s 缓存，过滤 `NoDisplay`/`Hidden`） | 否 |
| **应用选择与授权** | `getApp` | 返回合并的 `AppResult` + `authorization`（64 位小写 hex `sha256` `id`、`persistable`）+ 可选 `applicationIcon` | 优先匹配运行中窗口；未命中时检索 `.desktop` 返回 `running: false`。身份 `id` 剥离易变 PID（基于 `/proc/<pid>/exe` 或 `.desktop` `Exec` 绝对路径），确保「始终允许」跨重启有效 | 否 |
| **授权后拉起** | `launchApp` | Host 在用户同意非运行应用后调用；**必须回显与 `getApp` 相同的 `appHandle`** | 清理 `%u/%U/%f/%F` 字段码后 `detached spawn`，轮询等待新窗口就绪并将 `{ pid, appName, windowId }` 原地绑定回同一 `appHandle` | 否 |
| **窗口枚举** | `listWindows` | 按 `appHandle` 返回该应用的 `WindowsResult`（含 `bounds`/`isOnScreen`/`onCurrentSpace`） | 按应用句柄精准过滤，结合 `_NET_WM_STATE_HIDDEN` 与 `_NET_CURRENT_DESKTOP`/`_NET_WM_DESKTOP` 准确计算可见性与当前工作区归属 | 否 |
| **状态与控件树** | `getState` | 返回 `StateResult`（回显 `appHandle`/`windowId`、`focusedWindowId`、`snapshotId`、`tree`、`windows`、`truncated`），支持 `maxElements`/`maxDepth`/`includeMenus`/`details` | Tier 1 走 CDP `Accessibility.getFullAXTree`，Tier 2 走常驻 AT-SPI 2 守护进程；每次新读替换并淘汰同 `appHandle` 旧快照 | 否 |
| **窗口焦点** | `activate` | 显式请求置顶激活窗口，返回 `{ dispatched, foregroundChanged }` | 发送 EWMH `_NET_ACTIVE_WINDOW` `ClientMessage`（`source=2` pager 绕过 Mutter 防焦点窃取，避免失效的 `XRaiseWindow`） | 否 |
| **窗口显示** | `show` | 返回 `ShowResult`: `{ dispatched, windowId, foregroundChanged }` | 恢复并显示目标/主窗口 | 否 |
| **窗口截图** | `screenshot` | 返回 `NativeScreenshotResult`（`coordinateSpace: "window-pixels"`、纯 base64 PNG、`pixelWidth/Height` 与解码图及 `bounds` 严密一致）+ 可选 `diagnostic` 帧 | 优先 CDP `Page.captureScreenshot`（被遮挡不黑图）；否则 X11 抓 Root `GetImage` 后按可见几何裁剪防 compositor 黑图，记录出屏裁剪偏移 `offsetX/Y`，同步发送 `capture.start` / `capture.*.done` 诊断帧 | 否 |
| **AX 动作列表** | `listActions` | 给定 `{ snapshotId, elementId }` 返回可用动作名数组；过期报 `STALE_SNAPSHOT` | 路由到颁发 `snapshotId` 的 CDP 或 AT-SPI 后端，严格校验快照归属与有效性 | 否 |
| **AX 默认触发** | `invoke` | 触发元素默认动作；无动作返回 `{ dispatched: false }` | AT-SPI 优先触发 `click`/`press`/`activate`/`toggle`；CDP 走无指针 DOM/CDP 触发；**绝不静默降级物理鼠标** | 否 |
| **AX 指定动作** | `performAction` | 触发具名动作及可选 JSON `argument` | AT-SPI / CDP 精确匹配动作名，缺失报 `ACTION_NOT_FOUND` | 否 |
| **AX 控件赋值** | `setValue` | 向控件写入值（不走键盘逐字回退） | AT-SPI 依次支持 `Atspi.Value` / `EditableText.set_text_contents` / `Selection`；CDP 走原生 setter + `input`/`change` 事件（兼容 React/Vue）；密码框受保护 | 否 |
| **AX 文本选区** | `selectText` | 支持 `text`、`prefix`、`suffix`、`selectionType` (`text`/`cursor_before`/`cursor_after`) | AT-SPI 基于 `Atspi.Text` 实现精确定位与选区；CDP 支持 `setSelectionRange` 与 `Range` 选区 | 否 |
| **点击** | `click` | 支持 `{ snapshotId, elementId }` 或像素/千分比坐标、`mouseButton`、`clickCount`、`modifiers`、`holdMs` | 1. 传 `elementId`：走 CDP/AT-SPI 语义动作（**不动物理指针、不降级 XTEST**）；2. 坐标：CDP 窗口走 `Input.dispatchMouseEvent`（零指针）；非 CDP 走 XTEST + `requirePointerTarget` 防遮挡误点 + RGBA `visual` diff | CDP/AT-SPI 否；X11 兜底是 |
| **悬停/移指针** | `mouseMove` | 默认无指针 `hoverRoute: "accessibility", systemPointerMoved: false`；仅显式 `useSystemPointer: true` 时经 Host 会话审批移动物理指针 | 1. `elementId` 或 CDP 坐标：返回 `hoverRoute: "accessibility", systemPointerMoved: false`；2. 非 CDP 坐标且未传 `useSystemPointer: true`：拒绝 `HOVER_REQUIRES_SYSTEM_POINTER`；3. 显式 `useSystemPointer: true`（经 Host 审批后）：移动物理指针并返回 `hoverRoute: "system-pointer", systemPointerMoved: true` | 仅显式审批后是 |
| **拖拽** | `drag` | 支持 `fromX/Y` → `toX/Y`、`mouseButton`、`modifiers`、`durationMs`、`steps` | CDP 走分段 `mouseMoved`（零指针）；X11 走分段 XTEST `MotionNotify` + `finally` 释放键鼠 + `visual` diff | CDP 否；X11 兜底是 |
| **滚轮** | `scroll` | `deltaLinesX/Y ∈ [-10, 10]`；**正数向上/向左**（`guidance.js:39`: positive values reveal content above or left） | CDP 映射 `deltaX = -dx*100, deltaY = -dy*100`；X11 映射 `dy>0 -> btn 4 (Up)`, `dy<0 -> btn 5 (Down)`, `dx>0 -> btn 6 (Left)`, `dx<0 -> btn 7 (Right)` | CDP 否；X11 兜底是 |
| **组合快捷键** | `pressKey` | `key` 与 `modifiers` 分离传参，支持完整按键与修饰键 | CDP 走 `Input.dispatchKeyEvent`；X11 基于 `GetKeyboardMapping` 动态查 keysym→keycode（不写死键码）并自动 `try/finally` 释放修饰键 | 否 |
| **按下/抬起键** | `sendKeyEvent` | 支持 `direction: "down" | "up"`，防中断卡键 | 追踪 `heldKeycodes`；在 `src/index.js` 实现官方 `backend.sendKeyEvent`，执行中止时通过 `client.requestCleanup('releaseHeldKeys', {})` 自动松键 | 否 |
| **文本输入** | `typeText` | 字面文本输入；换行发 `Return`、制表符发 `Tab` | 1. CDP 窗口走 `Input.insertText`（中文零延迟、零剪贴板触碰）；2. X11 纯 ASCII+`\r\n\t` 走 XTEST 快路径；3. X11 含中文/Unicode 走 `xclip` 握手粘贴与恢复 | 否 |
| **剪贴板粘贴** | `paste` | 支持 `format: "text" | "html"`；**仅当剪贴板未被外部改写时才恢复原剪贴板** | `xclip -selection clipboard` 支持 `-t text/html`；`stdio: ['pipe','ignore','ignore']` 防守护进程继承 fd；恢复前比对 `current === payload`，避免覆盖用户并发复制的新内容 | 否 |
| **权限查询** | `permissionStatus` | 不弹窗返回 `{ accessibility, screenRecording }` | 实测 X11 与 AT-SPI 可用性返回实时布尔状态 | 否 |
| **应用图标** | `applicationIcons` | 按路径返回符合 `ApplicationIcon`（≤ 65536 B PNG data URI）的映射表 | 优先读 X11 `_NET_WM_ICON` 经零依赖 `png.js` 编码，或解析 `hicolor`/`pixmaps` 主题 PNG | 否 |

### 2.2 安全模型与官方规范对齐清单

1. **绝不绕过官方授权层**：完全通过 `installCua(ctx, config, backend)` 注册 `cua` 工具。
   - 任何带 `appHandle` 的读/写调用（`click`/`invoke`/`setValue`/`screenshot` 等）在未经 `getApp` 授权前，由官方 `ApplicationAccess` 强制拦截并报 `APP_ACCESS_REQUIRED`；
   - 首次调用 `getApp`（包括未运行的 `.desktop` 应用）**必然触发用户授权弹窗**；用户点击「拒绝」后立即报 `APP_ACCESS_DENIED`，绝不触发 `launchApp` 或任何桌面交互。
2. **指针审批精确对齐**：开启 `systemPointer: true` + `requireSystemPointerApproval: true`。官方 `MouseControl` 仅在显式请求 `mouseMove({ useSystemPointer: true })` 时每会话询问一次并记住，不干扰无指针 `mouseMove` 与常规操作。
3. **元素操作绝不静默降级物理鼠标**：按官方 `guidance.js` 规定，`invoke` / `performAction` / `click(elementId)` / `mouseMove(elementId)` 仅走 AT-SPI / CDP 语义通道，失败时明确报错或返回 `{ dispatched: false }`，绝不私自切回 XTEST 移动物理鼠标。
4. **密码框严格脱敏**：AT-SPI 遇到 `Atspi.Role.PASSWORD_TEXT`、CDP 遇到 `<input type="password">` 或 `protected: true` 时，彻底屏蔽 `name`/`value`/`text`，仅保留 `(password)` 标记，绝不泄露明文密码。
5. **锁屏守卫（`SESSION_LOCKED`）**：通过 GNOME ScreenSaver D-Bus（`org.gnome.ScreenSaver.GetActive`）与 `loginctl show-session ... -p LockedHint` 检测锁屏，锁屏时所有交互操作直接拒绝 `SESSION_LOCKED`。
6. **复用官方 `COMMON_GUIDANCE`**：直接从 `@deepseek-ai/dsh-cua/guidance` 导入 `COMMON_GUIDANCE` 并附加 Linux 路由说明，使 `withSystemPointerGuidance()` 精确替换标准 `hoverSignature`。
7. **动作后可复核校验（超额增强）**：CDP 动作附带 `MutationObserver` DOM 突变与 URL 变化校验；X11 兜底动作附带动作前/后 120ms 的 RGBA 像素 diff（`visual: { changed, ratio, verified, warning? }`），主动暴露「静默未生效」。

### 2.3 已知边界与上游限制（诚实披露）

| 边界项 | 说明 |
|---|---|
| **仅支持 X11（不支持原生 Wayland）** | 原生 Wayland 会话无法使用 XTEST，调用 `getCapabilities` 明确返回 `WAYLAND_UNSUPPORTED`，不崩溃。 |
| **Web UI `cuaAccess.systemStatus()` 上游限制** | `@deepseek-ai/dsh-cua@0.2.2-rc.5` 源码（`lib/index.js:1384-1401`）的 `systemPermissions` 联合类型仅枚举了 `darwin` 与 `win32`。本插件不修改官方 `node_modules`，因此 Web UI 设置页调 `systemStatus()` 受上游限制；**TUI/Agent 的全部 `cua` 工具、授权弹窗与持久化完全不受影响**。 |
| **浏览器 CDP 需启用调试端口** | 若浏览器启动时未带 `--remote-debugging-port=<port> --remote-allow-origins=*`，插件会自动静默降级至 AT-SPI 2 / X11，不会报错。 |
| **应用级无障碍 `appLevelAccessibility: false`** | Linux 下通过窗口级 AT-SPI 2 / CDP 观察控件树，模型需先 `listWindows` 选定窗口再调 `getState`。 |
| **未实现 `openPermissionSettings`** | Linux X11 无 macOS 风格的系统隐私授权面板，该方法返回 `UNSUPPORTED`。 |

---

## 3. 配置项与安装

### 安装到 DSH Profile

```bash
# 本地 link 安装（推荐：改源码后新开会话即生效，DSH 升级不覆盖）
dsh plugin --profile dsh-tui add link:/path/to/dsh-cua-linux
```

或在 DSH 内调用 `plugin_manager(action="install_bundle", target="/path/to/dsh-cua-linux")` / **Plugins → Add plugin**。

> **模块解析说明**：本插件在 `package.json` 中将 `@deepseek-ai/dsh-cua`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 声明为 optional `peerDependencies`，运行时由 DSH `dsh-app-boot` 的 `ProfileRuntimeResolution` 自动路由至 DSH 安装目录，**无需手工建软链**；仅第三方运行时依赖 `x11`（`^4.4.0`）安装在插件本地供独立子进程 `src/helper.mjs` 使用。

### 配置选项（`cordis.patch.yml`）

插件完整继承官方 `CuaConfig` 全部字段，并扩展 2 个 Linux 专属可选项：

```yaml
- id: cua-linux
  name: dsh-cua-linux
  disabled: !!js process.platform !== 'linux'
  config:
    # false 挂在 host scope，适配 dsh-tui 默认 standard 与 ptc 等所有 preset
    agentPreset: false
    # mouseMove({ useSystemPointer: true }) 每会话询问一次；不影响 CDP/AT-SPI 无指针操作
    requireSystemPointerApproval: true
    # 可选：指定隔离虚拟桌面（如配合 Xephyr :99 实现 100% 物理鼠标与剪贴板隔离）
    # display: ':99'
    # 可选：针对 Chromium/Edge/Electron 探测的 DevTools 端口列表
    cdpPorts:
      - 9222
      - 9223
```

---

## 4. 环境依赖与验证

### 本机运行前置
- Node.js `>= 22.18`
- X11 会话
- 可选增强：
  - AT-SPI 2：`python3-gi` + `gir1.2-atspi-2.0`，且开启 `gsettings set org.gnome.desktop.interface toolkit-accessibility true`
  - Unicode/HTML 剪贴板粘贴：`xclip`
  - 浏览器零指针 CDP：启动浏览器时附带 `--remote-debugging-port=9222 --remote-allow-origins=*`

### 自动化回归测试

```bash
cd /path/to/dsh-cua-linux
npm install --no-audit --no-fund
npm run check      # 全 JS 语法 + Python atspi-daemon.py 编译校验
npm run smoke:x11  # X11 连接 + 窗口枚举 + GetImage/PNG IHDR 冒烟
npm test           # 15 项全套测试（顺序执行，覆盖激活、AT-SPI、CDP、桌面生态、GTK3 E2E、协议与安全集成）
```

---

## 5. 许可与致谢

MIT License。见 [LICENSE](./LICENSE)。

`src/lib/x11.js`、`src/lib/png.js`、`src/lib/verify.js`、`src/lib/cdp.js` 及 `src/lib/atspi-daemon.py` 包含派生自 [`ethanrise/dsh-cua-linux`](https://github.com/ethanrise/dsh-cua-linux)（MIT License）的代码或设计，并完整保留了 6 条 X11/XTEST 实战避坑注释。
