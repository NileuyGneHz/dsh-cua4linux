#!/usr/bin/env python3
"""Persistent AT-SPI 2 NDJSON daemon for dsh-cua-linux.

Communicates over stdin/stdout with one JSON object per line.
All diagnostic logs go strictly to stderr so stdout stays clean NDJSON.
"""

import json
import os
import secrets
import sys
import traceback

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

# Keep stdout strictly reserved for NDJSON responses.
def log(msg):
    sys.stderr.write(f"[atspi-daemon] {msg}\n")
    sys.stderr.flush()


class DaemonError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def init_atspi():
    Atspi.init()
    try:
        Atspi.set_timeout(600, 1200)
    except Exception as exc:
        log(f"Atspi.set_timeout failed: {exc}")


def _read_ppid(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as f:
            stat = f.read()
        rparen = stat.rfind(")")
        if rparen < 0:
            return None
        fields = stat[rparen + 2 :].split()
        # fields[0] is state, fields[1] is ppid
        return int(fields[1]) if len(fields) > 1 else None
    except Exception:
        return None


def _build_pid_tree(root_pid):
    """Return set containing root_pid and all descendant PIDs via /proc/<pid>/stat."""
    if not root_pid or root_pid <= 0:
        return set()
    children = {}
    try:
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            ppid = _read_ppid(pid)
            if ppid is not None:
                children.setdefault(ppid, []).append(pid)
    except Exception:
        return {root_pid}

    result = set()
    stack = [int(root_pid)]
    while stack:
        cur = stack.pop()
        if cur in result:
            continue
        result.add(cur)
        for ch in children.get(cur, ()):
            if ch not in result:
                stack.append(ch)
    return result


def _safe_call(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _get_role(node):
    return _safe_call(node.get_role, None)


def _get_role_name(node):
    name = _safe_call(node.get_role_name, "")
    if name:
        return str(name).replace(" ", "_").lower()
    return "unknown"


def _is_password_node(node):
    return _get_role(node) == Atspi.Role.PASSWORD_TEXT


def _get_name(node):
    if _is_password_node(node):
        return ""
    val = _safe_call(node.get_name, "")
    return str(val) if val else ""


def _get_states(node, is_password=False):
    states = []
    state_set = _safe_call(node.get_state_set, None)
    if state_set is None:
        return ["password"] if is_password else states

    mapping = [
        (Atspi.StateType.FOCUSED, "focused"),
        (Atspi.StateType.ENABLED, "enabled"),
        (Atspi.StateType.SENSITIVE, "sensitive"),
        (Atspi.StateType.CHECKED, "checked"),
        (Atspi.StateType.SELECTED, "selected"),
        (Atspi.StateType.EXPANDED, "expanded"),
        (Atspi.StateType.PRESSED, "pressed"),
        (Atspi.StateType.MODAL, "modal"),
        (Atspi.StateType.VISIBLE, "visible"),
        (Atspi.StateType.SHOWING, "showing"),
        (Atspi.StateType.EDITABLE, "editable"),
        (Atspi.StateType.DEFUNCT, "defunct"),
    ]
    for st, label in mapping:
        if is_password and label == "editable":
            continue
        if _safe_call(lambda s=st: state_set.contains(s), False):
            states.append(label)

    if is_password:
        states.append("password")
    return states


def _get_actions(node):
    iface = _safe_call(node.get_action_iface, None)
    if iface is None:
        return []
    n = _safe_call(iface.get_n_actions, 0) or 0
    out = []
    for i in range(n):
        name = _safe_call(lambda idx=i: iface.get_action_name(idx), "")
        if not name:
            name = _safe_call(lambda idx=i: iface.get_name(idx), "")
        out.append(str(name) if name else f"action_{i}")
    return out


def _get_bounds(node):
    comp = _safe_call(node.get_component_iface, None)
    if comp is None:
        return None
    ext = _safe_call(lambda: comp.get_extents(Atspi.CoordType.SCREEN), None)
    if ext is None:
        return None
    return (int(ext.x), int(ext.y), int(ext.width), int(ext.height))


def _get_text_preview(node, is_password=False):
    if is_password:
        return ""
    text_iface = _safe_call(node.get_text_iface, None)
    if text_iface is None:
        return ""
    count = _safe_call(text_iface.get_character_count, 0) or 0
    if count <= 0:
        return ""
    limit = min(count, 120)
    txt = _safe_call(lambda: Atspi.Text.get_text(text_iface, 0, limit), "")
    if not txt:
        return ""
    txt = str(txt).replace("\n", "\\n")
    return txt + ("..." if count > limit else "")


def _get_value_str(node, is_password=False):
    if is_password:
        return ""
    val_iface = _safe_call(node.get_value_iface, None)
    if val_iface is None:
        return ""
    cur = _safe_call(val_iface.get_current_value, None)
    if cur is None:
        return ""
    return str(cur)


def _match_top_level_window(window_spec):
    desktop = Atspi.get_desktop(0)
    if desktop is None:
        raise DaemonError("ATSPI_UNAVAILABLE", "AT-SPI desktop root is unavailable")

    target_pid = window_spec.get("pid")
    target_title = (window_spec.get("title") or "").strip()
    target_app_name = (window_spec.get("appName") or "").strip().lower()
    allow_desc = window_spec.get("allowDescendants", True)

    pid_set = _build_pid_tree(target_pid) if (target_pid and allow_desc) else ({int(target_pid)} if target_pid else set())

    app_count = _safe_call(desktop.get_child_count, 0) or 0
    pid_apps = []
    name_apps = []

    for i in range(app_count):
        app = _safe_call(lambda idx=i: desktop.get_child_at_index(idx), None)
        if app is None:
            continue
        app_pid = _safe_call(app.get_process_id, 0) or 0
        app_name = (_safe_call(app.get_name, "") or "").strip().lower()
        if pid_set and app_pid in pid_set:
            pid_apps.append(app)
        elif target_app_name and (target_app_name in app_name or app_name in target_app_name):
            name_apps.append(app)

    def pick_window_in_apps(apps):
        exact_matches = []
        substr_matches = []
        fallback_wins = []
        for app in apps:
            wcount = _safe_call(app.get_child_count, 0) or 0
            for j in range(wcount):
                win = _safe_call(lambda a=app, idx=j: a.get_child_at_index(idx), None)
                if win is None:
                    continue
                role = _get_role(win)
                if role not in (
                    Atspi.Role.FRAME,
                    Atspi.Role.DIALOG,
                    Atspi.Role.WINDOW,
                    Atspi.Role.APPLICATION,
                    Atspi.Role.ALERT,
                    Atspi.Role.FILE_CHOOSER,
                    Atspi.Role.COLOR_CHOOSER,
                    Atspi.Role.FONT_CHOOSER,
                ):
                    continue
                wtitle = (_safe_call(win.get_name, "") or "").strip()
                if target_title:
                    if wtitle == target_title:
                        exact_matches.append(win)
                    elif target_title.lower() in wtitle.lower() or (wtitle and wtitle.lower() in target_title.lower()):
                        substr_matches.append(win)
                    else:
                        fallback_wins.append(win)
                else:
                    fallback_wins.append(win)
        if exact_matches:
            return exact_matches[0]
        if substr_matches:
            return substr_matches[0]
        if fallback_wins:
            return fallback_wins[0]
        return None

    win = pick_window_in_apps(pid_apps)
    if win is not None:
        return win

    if pid_apps and len(pid_apps) == 1:
        return pid_apps[0]

    win = pick_window_in_apps(name_apps)
    if win is not None:
        return win

    # Fallback: scan all non-decorator apps by exact/substring title match.
    if target_title:
        all_apps = []
        for i in range(app_count):
            app = _safe_call(lambda idx=i: desktop.get_child_at_index(idx), None)
            if app is None:
                continue
            aname = (_safe_call(app.get_name, "") or "").strip().lower()
            if aname == "mutter-x11-frames":
                continue
            all_apps.append(app)
        exact = []
        substr = []
        for app in all_apps:
            wcount = _safe_call(app.get_child_count, 0) or 0
            for j in range(wcount):
                w = _safe_call(lambda a=app, idx=j: a.get_child_at_index(idx), None)
                if w is None:
                    continue
                wtitle = (_safe_call(w.get_name, "") or "").strip()
                if wtitle == target_title:
                    exact.append(w)
                elif target_title.lower() in wtitle.lower():
                    substr.append(w)
        if exact:
            return exact[0]
        if substr:
            return substr[0]

    raise DaemonError(
        "WINDOW_NOT_FOUND",
        f"No AT-SPI window matched pid={target_pid} title={target_title!r} appName={target_app_name!r}",
    )


class AtspiDaemon:
    def __init__(self):
        self.snapshots = {}
        self.seq = 0

    def _get_snapshot_element(self, params):
        snapshot_id = params.get("snapshotId")
        element_id = params.get("elementId")
        snap = self.snapshots.get(snapshot_id)
        if snap is None:
            raise DaemonError(
                "STALE_SNAPSHOT",
                f"Snapshot {snapshot_id!r} is missing or has been replaced by a newer observe.",
            )
        node = snap["elements"].get(element_id)
        if node is None:
            raise DaemonError(
                "ELEMENT_NOT_FOUND",
                f"Element {element_id!r} not found in snapshot {snapshot_id!r}.",
            )
        return node

    def _evict_app_snapshots(self, app_key, window_id):
        stale = []
        for sid, snap in self.snapshots.items():
            if app_key is not None and snap.get("appKey") == app_key:
                stale.append(sid)
            elif app_key is None and window_id is not None and snap.get("windowId") == window_id:
                stale.append(sid)
        for sid in stale:
            del self.snapshots[sid]

    def handle_observe(self, params):
        window_spec = params.get("window") or {}
        app_key = params.get("appKey")
        window_id = window_spec.get("windowId")
        max_elements = int(params.get("maxElements") or 250)
        max_depth = int(params.get("maxDepth") or 12)
        include_menus = bool(params.get("includeMenus", False))
        details = bool(params.get("details", False))

        root_node = _match_top_level_window(window_spec)

        self.seq += 1
        snapshot_id = f"atspi-{self.seq}-{secrets.token_hex(4)}"
        elements = {}
        lines = []
        truncated = False
        counter = 0

        menu_roles = {
            Atspi.Role.MENU,
            Atspi.Role.POPUP_MENU,
            Atspi.Role.MENU_BAR,
        }

        def walk(node, depth):
            nonlocal counter, truncated
            if node is None:
                return
            if counter >= max_elements:
                truncated = True
                return
            if depth > max_depth:
                truncated = True
                return

            counter += 1
            eid = f"e{counter}"
            elements[eid] = node

            role = _get_role(node)
            role_name = _get_role_name(node)
            is_pw = role == Atspi.Role.PASSWORD_TEXT
            name = "" if is_pw else _get_name(node)
            states = _get_states(node, is_password=is_pw)

            # Filter noisy states for compact output unless details requested
            if details:
                display_states = states
            else:
                compact_keep = {
                    "focused",
                    "enabled",
                    "checked",
                    "selected",
                    "expanded",
                    "pressed",
                    "modal",
                    "editable",
                    "password",
                    "defunct",
                }
                display_states = [s for s in states if s in compact_keep]

            indent = "  " * depth
            parts = [f"{indent}[{eid}] {role_name}"]
            if not is_pw and name:
                safe_name = name.replace("\n", " ").replace('"', '\\"')
                if len(safe_name) > 80:
                    safe_name = safe_name[:77] + "..."
                parts.append(f'"{safe_name}"')

            if not is_pw:
                txt = _get_text_preview(node, is_password=False)
                if txt and txt != name:
                    safe_txt = txt.replace('"', '\\"')
                    parts.append(f'text="{safe_txt}"')
                val_str = _get_value_str(node, is_password=False)
                if val_str:
                    parts.append(f"value={val_str}")

            if display_states:
                parts.append(f"({', '.join(display_states)})")

            if details:
                bounds = _get_bounds(node)
                if bounds is not None:
                    parts.append(f"bounds=({bounds[0]},{bounds[1]},{bounds[2]},{bounds[3]})")
                acts = _get_actions(node)
                if acts:
                    parts.append(f"actions=[{', '.join(acts)}]")

            lines.append(" ".join(parts))

            if role in menu_roles and not include_menus:
                return

            ccount = _safe_call(node.get_child_count, 0) or 0
            for idx in range(ccount):
                if counter >= max_elements:
                    truncated = True
                    break
                child = _safe_call(lambda n=node, i=idx: n.get_child_at_index(i), None)
                if child is not None:
                    walk(child, depth + 1)

        walk(root_node, 0)

        self._evict_app_snapshots(app_key, window_id)
        self.snapshots[snapshot_id] = {
            "appKey": app_key,
            "windowId": window_id,
            "elements": elements,
        }

        return {
            "snapshotId": snapshot_id,
            "tree": "\n".join(lines),
            "truncated": truncated,
            "elementCount": len(elements),
        }

    def handle_list_actions(self, params):
        node = self._get_snapshot_element(params)
        return {"actions": _get_actions(node)}

    def _do_preferred_action(self, node):
        iface = _safe_call(node.get_action_iface, None)
        if iface is None:
            return None
        n = _safe_call(iface.get_n_actions, 0) or 0
        if n <= 0:
            return None
        preferred = ("click", "press", "activate", "toggle")
        chosen = 0
        for i in range(n):
            aname = (_safe_call(lambda idx=i: iface.get_name(idx), "") or "").strip().lower()
            if aname in preferred:
                chosen = i
                break
        ok = _safe_call(lambda: iface.do_action(chosen), False)
        return bool(ok)

    def handle_invoke(self, params):
        node = self._get_snapshot_element(params)
        res = self._do_preferred_action(node)
        if res is None:
            return {"dispatched": False}
        return {"dispatched": bool(res)}

    def handle_perform_action(self, params):
        node = self._get_snapshot_element(params)
        target_action = params.get("action")
        if not target_action:
            raise DaemonError("ACTION_NOT_FOUND", "Action name is required")
        iface = _safe_call(node.get_action_iface, None)
        if iface is None:
            raise DaemonError("ACTION_NOT_FOUND", f"Element exposes no actions; cannot perform {target_action!r}")
        n = _safe_call(iface.get_n_actions, 0) or 0
        for i in range(n):
            name = _safe_call(lambda idx=i: iface.get_name(idx), "")
            if not name:
                name = _safe_call(lambda idx=i: iface.get_action_name(idx), "")
            if str(name) == str(target_action):
                ok = _safe_call(lambda idx=i: iface.do_action(idx), False)
                return {"dispatched": bool(ok)}
        raise DaemonError("ACTION_NOT_FOUND", f"Action {target_action!r} not found on element")

    def handle_set_value(self, params):
        node = self._get_snapshot_element(params)
        if _is_password_node(node):
            raise DaemonError("ELEMENT_ACTION_UNAVAILABLE", "setValue is blocked on password fields")
        value = params.get("value")

        # 1. Try Atspi.Value for numeric values
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            val_iface = _safe_call(node.get_value_iface, None)
            if val_iface is not None:
                ok = _safe_call(lambda: val_iface.set_current_value(float(value)), False)
                if ok:
                    return {"dispatched": True}

        # 2. Try Atspi.EditableText
        edit_iface = _safe_call(node.get_editable_text_iface, None)
        if edit_iface is not None:
            ok = _safe_call(lambda: edit_iface.set_text_contents("" if value is None else str(value)), False)
            if ok:
                return {"dispatched": True}

        # 3. Try Atspi.Selection (by index or child name)
        sel_iface = _safe_call(node.get_selection_iface, None)
        if sel_iface is not None:
            if isinstance(value, int) and not isinstance(value, bool):
                ok = _safe_call(lambda: sel_iface.select_child(value), False)
                if ok:
                    return {"dispatched": True}
            else:
                target_str = str(value)
                ccount = _safe_call(node.get_child_count, 0) or 0
                for idx in range(ccount):
                    child = _safe_call(lambda i=idx: node.get_child_at_index(i), None)
                    if child is not None and _get_name(child) == target_str:
                        ok = _safe_call(lambda i=idx: sel_iface.select_child(i), False)
                        if ok:
                            return {"dispatched": True}

        return {"dispatched": False}

    def handle_select_text(self, params):
        node = self._get_snapshot_element(params)
        if _is_password_node(node):
            raise DaemonError("ELEMENT_ACTION_UNAVAILABLE", "selectText is blocked on password fields")

        text_iface = _safe_call(node.get_text_iface, None)
        if text_iface is None:
            raise DaemonError("ELEMENT_ACTION_UNAVAILABLE", "Element does not support Atspi.Text")

        needle = params.get("text")
        if needle is None or str(needle) == "":
            raise DaemonError("INVALID_ARGUMENT", "selectText requires non-empty text")
        needle = str(needle)
        prefix = params.get("prefix")
        suffix = params.get("suffix")
        selection_type = params.get("selectionType") or "text"

        total_len = _safe_call(text_iface.get_character_count, 0) or 0
        full_text = _safe_call(lambda: Atspi.Text.get_text(text_iface, 0, total_len), "") or ""

        start = -1
        search_from = 0
        while True:
            idx = full_text.find(needle, search_from)
            if idx < 0:
                break
            ok_prefix = True
            ok_suffix = True
            if prefix is not None:
                p = str(prefix)
                ok_prefix = full_text[max(0, idx - len(p)) : idx] == p
            if suffix is not None:
                s = str(suffix)
                end_pos = idx + len(needle)
                ok_suffix = full_text[end_pos : end_pos + len(s)] == s
            if ok_prefix and ok_suffix:
                start = idx
                break
            search_from = idx + 1

        if start < 0:
            raise DaemonError("TEXT_NOT_FOUND", f"Text {needle!r} not found in element")

        end = start + len(needle)

        # Clear existing selections if any
        n_sel = _safe_call(text_iface.get_n_selections, 0) or 0
        for i in range(n_sel - 1, -1, -1):
            _safe_call(lambda idx=i: text_iface.remove_selection(idx), False)

        if selection_type == "cursor_before":
            ok = _safe_call(lambda: text_iface.set_caret_offset(start), False)
            return {"dispatched": bool(ok)}
        if selection_type == "cursor_after":
            ok = _safe_call(lambda: text_iface.set_caret_offset(end), False)
            return {"dispatched": bool(ok)}
        if selection_type == "text":
            ok = _safe_call(lambda: text_iface.add_selection(start, end), False)
            if not ok:
                ok = _safe_call(lambda: text_iface.set_selection(0, start, end), False)
            return {"dispatched": bool(ok)}

        raise DaemonError("INVALID_ARGUMENT", f"Unsupported selectionType: {selection_type!r}")

    def handle_element_hover(self, params):
        node = self._get_snapshot_element(params)
        comp = _safe_call(node.get_component_iface, None)
        dispatched = False
        if comp is not None:
            # Never move physical pointer; use accessibility scroll/focus only.
            scrolled = _safe_call(lambda: comp.scroll_to(Atspi.ScrollType.ANYWHERE), False)
            focused = _safe_call(comp.grab_focus, False)
            dispatched = bool(scrolled or focused)
        return {
            "dispatched": dispatched,
            "hoverRoute": "accessibility",
            "systemPointerMoved": False,
        }

    def handle_element_click(self, params):
        node = self._get_snapshot_element(params)
        mouse_button = params.get("mouseButton")
        click_count = params.get("clickCount")
        if mouse_button not in (None, "left") or click_count not in (None, 1):
            raise DaemonError(
                "ELEMENT_ACTION_UNAVAILABLE",
                "AT-SPI elementClick only supports single left-button click",
            )
        res = self._do_preferred_action(node)
        if res is None:
            raise DaemonError(
                "ELEMENT_ACTION_UNAVAILABLE",
                "Element has no AT-SPI action to click",
            )
        return {"dispatched": bool(res)}

    def dispatch(self, method, params):
        handlers = {
            "observe": self.handle_observe,
            "listActions": self.handle_list_actions,
            "invoke": self.handle_invoke,
            "performAction": self.handle_perform_action,
            "setValue": self.handle_set_value,
            "selectText": self.handle_select_text,
            "elementHover": self.handle_element_hover,
            "elementClick": self.handle_element_click,
        }
        handler = handlers.get(method)
        if handler is None:
            raise DaemonError("METHOD_NOT_FOUND", f"Unknown AT-SPI method: {method!r}")
        return handler(params or {})


def main():
    init_atspi()
    daemon = AtspiDaemon()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            method = req.get("method")
            params = req.get("params") or {}
            result = daemon.dispatch(method, params)
            resp = {"id": req_id, "result": result}
        except DaemonError as exc:
            resp = {"id": req_id, "error": {"code": exc.code, "message": exc.message}}
        except Exception as exc:
            log(f"Unhandled error: {exc}\n{traceback.format_exc()}")
            resp = {"id": req_id, "error": {"code": "INTERNAL_ERROR", "message": str(exc)}}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
