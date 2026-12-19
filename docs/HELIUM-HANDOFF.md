# Helium 协作交接卡：Track 1（AT-SPI 2）+ Track 3（桌面生态与系统守卫）

> **仓库路径**：`/home/nileuy/dsh-plugins/dsh-cua-linux`（GitHub: `https://github.com/NileuyGneHz/dsh-cua4linux`）
> **当前进度**：
> - `v0.1.0-mvp` 基线已完成并安装到 `dsh-tui` profile；
> - **Track 2（Browser CDP 零指针通道）已由 Antigravity 完成并通过实机测试**（`src/lib/cdp.js`、`src/lib/cdp-bridge.js`、`tests/cdp.test.mjs`）；
> - **你（Helium）负责 Track 1 + Track 3**；全部绿灯后由 Antigravity 执行 Track 4 合流（修改 `src/helper.mjs`、`src/index.js`、`cordis.patch.yml`）。

---

## 0. 文件边界纪律（防合并冲突）

- **你独占创建/修改的文件**：
  - **Track 1**：`src/lib/atspi-daemon.py`、`src/lib/atspi-client.js`、`tests/atspi.test.mjs`
  - **Track 3**：`src/lib/desktop-apps.js`、`src/lib/app-icons.js`、`src/lib/session-guard.js`、`src/lib/clipboard.js`、`src/lib/x11.js`、`tests/desktop-and-guards.test.mjs`
- **请勿修改的文件**（留给 Track 4 合流）：
  - `src/helper.mjs`、`src/index.js`、`cordis.patch.yml`、`src/lib/cdp.js`、`src/lib/cdp-bridge.js`、`tests/cdp.test.mjs`
- **不要改动 `~/deepseekHarness/node_modules`**（保持官方安装纯净）。
- **保持零新增 npm 依赖**（Node 24 原生能力 + 本机已验证可用的 `python3` / `gi.repository.Atspi` / `gdbus` / `loginctl` / `xclip` / 已安装的 `x11` 包）。

---

## 1. Track 1：AT-SPI 2 常驻无障碍引擎

### 1.1 `src/lib/atspi-daemon.py`
常驻 Python 3 NDJSON 子进程（避免每次调用冷启动 Python+GI 浪费 150ms），通过 `stdin`/`stdout` 一行一 JSON 通信（日志只写 `stderr`，绝不污染 `stdout`）：
- 初始化：`Atspi.init()` + `Atspi.set_timeout(600, 1200)`；收到 stdin EOF 优雅退出。
- 窗口匹配：接收 `window: { pid, title, windowId, appName?, allowDescendants?: true }`，从 `Atspi.get_desktop(0)` 按 PID（及 `/proc/<pid>/stat` 子进程树）和标题匹配顶层窗口。
- 快照表：`snapshots[snapshotId] = { appKey, windowId, elements: { "e1": node, ... } }`；每次 `observe` 颁发新 `snapshotId` 并淘汰该 `appKey` 的旧快照；过期 `snapshotId` 统一回 `error: { code: "STALE_SNAPSHOT", message: "..." }`。
- **硬性安全红线**：
  1. 遇到 `node.get_role() == Atspi.Role.PASSWORD_TEXT` 时，**必须脱敏**：`name = ""`、`value = ""`、`text = ""`、`editable = false`，树中标注 `(password)`，绝不泄露明文；
  2. 元素操作（`invoke`/`performAction`/`elementClick`/`elementHover`）**严禁**退回 XTEST 移动物理鼠标，若节点不支持对应动作则报错（`ELEMENT_ACTION_UNAVAILABLE` / `ACTION_NOT_FOUND`）或返回 `{ dispatched: false }`。
- 需支持的 8 个 NDJSON 请求：
  1. `observe`: `{ appKey, window, maxElements, maxDepth, includeMenus, details }` → `{ snapshotId, tree, truncated, elementCount }`
     - 紧凑渲染格式：`[e12] button "Submit" (focused, enabled)`；`details: true` 附加 `bounds=(x,y,w,h) actions=[...]`。
  2. `listActions`: `{ snapshotId, elementId }` → `{ actions: string[] }`
  3. `invoke`: `{ snapshotId, elementId }` → 优先触发 `click`/`press`/`activate`/`toggle`，否则第 0 个 action；无动作返回 `{ dispatched: false }`
  4. `performAction`: `{ snapshotId, elementId, action, argument? }` → 精确执行动作，找不到抛 `ACTION_NOT_FOUND`
  5. `setValue`: `{ snapshotId, elementId, value }` → 依次尝试 `Atspi.Value`、`Atspi.EditableText.set_text_contents`、`Atspi.Selection`
  6. `selectText`: `{ snapshotId, elementId, text, prefix?, suffix?, selectionType? }` → 通过 `Atspi.Text` 实现 `text` / `cursor_before` / `cursor_after`
  7. `elementHover`: `{ snapshotId, elementId }` → `Atspi.Component.grab_focus()` / `scroll_to`（不动物理鼠标），返回 `{ dispatched: true, hoverRoute: "accessibility", systemPointerMoved: false }`
  8. `elementClick`: `{ snapshotId, elementId, mouseButton?, clickCount? }` → 仅对左键单击走 `Atspi.Action.do_action`，其他返回 `ELEMENT_ACTION_UNAVAILABLE`

### 1.2 `src/lib/atspi-client.js`（Track 4 强依赖的精确导出签名）
```js
export class AtspiClient {
  constructor(options = {}) // { pythonPath?: 'python3', timeoutMs?: 3000 }
  async isAvailable()       // Promise<boolean>
  async observe(params)     // -> { snapshotId, tree, truncated, elementCount }
  async listActions(snapshotId, elementId)                 // -> string[]
  async invoke(snapshotId, elementId)                      // -> { dispatched: boolean }
  async performAction(snapshotId, elementId, action, arg)  // -> { dispatched: boolean }
  async setValue(snapshotId, elementId, value)             // -> { dispatched: boolean }
  async selectText(snapshotId, elementId, opts)            // -> { dispatched: boolean }
  async elementHover(snapshotId, elementId)                // -> { dispatched, hoverRoute: 'accessibility', systemPointerMoved: false }
  async elementClick(snapshotId, elementId, opts)          // -> { dispatched: boolean }
  hasSnapshot(snapshotId)                                  // -> boolean (供 Track 4 反查 snapshotId 归属)
  async close()
}
```

### 1.3 `tests/atspi.test.mjs` 必过断言
起一个临时 GTK3 窗口（含按钮、普通 `Gtk.Entry`、**密码框 `set_visibility(False)` 预填 `"SECRET_123"`**）：
1. `observe` 返回非空 `tree` 与 `elementId`，且 `!tree.includes('SECRET_123')`；
2. `invoke` 触发按钮回调，且前后调用 X11 `QueryPointer(root)` 确认物理鼠标坐标 `(rootX, rootY)` **0 像素偏移**；
3. `setValue` 写入 `"AT-SPI 中文测试"` 且系统剪贴板未被改动；
4. `selectText` 选中子串生效；
5. 二次 `observe` 后用旧 `snapshotId` 调 `invoke` 必抛 `STALE_SNAPSHOT`。

---

## 2. Track 3：桌面应用生态、系统守卫与输入完整度

### 2.1 `src/lib/desktop-apps.js`
扫描 `/usr/share/applications/*.desktop` 与 `~/.local/share/applications/*.desktop`（30s 内存缓存，忽略 `NoDisplay=true`/`Hidden=true`），导出：
```js
export async function listInstalledApps({ forceRefresh = false } = {})
// -> Array<{ id, desktopFile, displayName, genericName, exec, execPath, iconName, wmClass }>

export async function findApps(query, runningWindows, maxMatches = 20)
// -> FoundAppsResult:
//    运行中: { id, displayName, path, isRunning: true, pid }
//    未运行: { id, displayName, path, isRunning: false }

export async function resolveInstalledApp(selector)
// -> { appHandle: `launch:${entry.id}`, name: entry.displayName, running: false,
//      authorization: { id: sha256('linux-exe:' + execPath), name, executablePath: execPath, persistable: true },
//      desktopEntry: entry } | null

export async function launchDesktopApp(desktopEntry, x11Backend, { timeoutMs = 15000 } = {})
// 清理 %u/%U/%f/%F 后 detached spawn，轮询等待新窗口出现 -> { pid, windowId, appName }
```

### 2.2 `src/lib/app-icons.js`
严格符合 `@deepseek-ai/dsh-cua` `ApplicationIcon` schema（≤ 65536 字符，`/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/`）：
```js
export async function getWindowIcon(wid, x11Backend)          // -> string | undefined (读 _NET_WM_ICON 经 png.js 编码)
export async function getIconForDesktopEntry(desktopEntry)    // -> string | undefined (查 hicolor/pixmaps PNG)
export async function getIconsByPaths(paths)                  // -> Record<string, string> (给 applicationIcons 用)
```

### 2.3 `src/lib/session-guard.js`
```js
export async function isSessionLocked()       // -> Promise<boolean | null> (优先 gdbus org.gnome.ScreenSaver.GetActive，回退 loginctl LockedHint)
export async function assertSessionUnlocked() // true 时抛 { code: 'SESSION_LOCKED', message: '...' }
```

### 2.4 `src/lib/clipboard.js` 增量升级
1. `writeClipboard(text, timeoutMs = 1500, { format = 'text' } = {})`：支持 `format === 'html'`（走 `xclip -selection clipboard -t text/html -i`），保持 `stdio: ['pipe', 'ignore', 'ignore']` 防 fd 泄漏！
2. `pasteViaClipboard(wid, text, x11Backend, options)`：
   - 透传 `format: options.format ?? 'text'`；
   - **剪贴板防覆盖竞争保护**：恢复 `previous` 前先 `const current = await readClipboard()`，仅当 `current === payload` 时才写回 `previous`（若期间外部写入了新内容则保留外部内容）。

### 2.5 `src/lib/x11.js` 增量升级
**务必保留全部 6 条既有踩坑注释**，并补充 4 项：
1. **修复 `scroll` 方向约定**：新增 `scrollLines(wid, x, y, deltaLinesX, deltaLinesY)`（或清晰对齐注释），严格遵守官方 [guidance.js:39](file:///home/nileuy/deepseekHarness/node_modules/@deepseek-ai/dsh-cua/lib/guidance.js#L39)：`deltaLinesY > 0` → X11 button 4 (Up)，`deltaLinesY < 0` → button 5 (Down)；`deltaLinesX > 0` → button 6 (Left)，`deltaLinesX < 0` → button 7 (Right)。
2. **`typeAscii` 支持换行和制表符**：`\r\n` / `\n` 发 `Return` (`0xff0d`)，`\t` 发 `Tab` (`0xff09`)。
3. **`getWindowIconRGBA(wid)`**：读取 `_NET_WM_ICON` 属性，选最接近 48×48 的图标转 RGBA 返回 `{ width, height, rgba } | null`。
4. **按住键追踪与清理**：在 `sendKeyEvent(key, 'down' | 'up', wid)` 中维护 `heldKeycodes = new Set()`，导出 `releaseAllHeldKeys()` 并在 `close()` 前自动释放全部未抬起键码。

### 2.6 `tests/desktop-and-guards.test.mjs` 必过断言
1. `findApps` 能同时搜出运行中与未运行的 `.desktop` 应用，符合 `FoundAppsResult`；
2. `getWindowIcon` / `getIconsByPaths` 返回符合 `ApplicationIcon` 正则且长度 ≤ 65536 的 PNG data URI；
3. `isSessionLocked()` 在当前解锁桌面返回 `false`；
4. `clipboard.js` 模拟粘贴期间外部改写剪贴板时，不覆盖外部新值；
5. `x11.js` `sendKeyEvent('shift', 'down')` 后 `releaseAllHeldKeys()` 清空按住集合；`scrollLines` 方向映射单元测试通过。

---

## 3. 验收与提交命令

完成 Track 1 与 Track 3 后，请实跑以下命令并确保**全部退出码 0**：
```bash
cd /home/nileuy/dsh-plugins/dsh-cua-linux
python3 -m py_compile src/lib/atspi-daemon.py
node --check src/lib/*.js
node --test --test-concurrency=1 tests/atspi.test.mjs tests/desktop-and-guards.test.mjs
npm test
```
通过后可提交独立 commit（如 `feat(atspi): add Track 1 AT-SPI 2 daemon & client` 与 `feat(desktop): add Track 3 desktop apps, icons, lock guard & x11 fixes`），并回报结果；随后 Antigravity 将直接拉起 Track 4 合流 `src/helper.mjs` 与 `src/index.js`。
