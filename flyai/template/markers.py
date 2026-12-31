"""ST-Prompt-Template 世界书标记 / 装饰器 / @INJECT 解析（纯函数）。

本模块只做字符串与结构解析，不执行任何 JS、不读写会话：

- 标题前缀：``[GENERATE:BEFORE/AFTER]``、``[GENERATE:{idx}:...]``、
  ``[GENERATE:REGEX:...]``、``[RENDER:BEFORE/AFTER]``、``[InitialVariables]``；
- 条目首行装饰器：``@@activate`` / ``@@if <expr>`` / ``@@private`` 等；
- ``@INJECT`` 行：``pos`` / ``target`` / ``index`` / ``at`` / ``role`` / ``regex``；
- ``[InitialVariables]`` / ``@@initial_variables`` 的 JSON 或 YAML 初值。

解析结果均为普通 dict / list，方便测试与 JSON 序列化。解析失败不抛异常
（直接调用 ``parse_*`` 时安全降级；需要严格模式可显式传 ``strict=True``）。
"""

from __future__ import annotations

import copy
import json
import re
from typing import Any, Dict, Iterable, Iterator, List, Optional, Tuple

from .vars import json_safe

try:  # PyYAML 在 requirements 中固定版本；缺失时仅支持 JSON
    import yaml  # type: ignore
except Exception:  # pragma: no cover - 环境缺 YAML
    yaml = None  # type: ignore

MAX_INITIAL_BYTES = 256 * 1024

INITIAL_TITLE_RE = re.compile(r"\[\s*InitialVariables\s*\]", re.IGNORECASE)
_GENERATE_RE = re.compile(r"^\s*(\[GENERATE\s*:\s*[^\]]*\])\s*(.*)$", re.IGNORECASE | re.DOTALL)
_RENDER_RE = re.compile(r"^\s*(\[RENDER\s*:\s*[^\]]*\])\s*(.*)$", re.IGNORECASE | re.DOTALL)
_TITLE_MARKER_RE = re.compile(
    r"\[\s*(?:GENERATE|RENDER)\s*:[^\]]*\]", re.IGNORECASE
)
_DECORATOR_RE = re.compile(r"^@@(@?)([A-Za-z_][A-Za-z0-9_-]*)(?:\s+(.*))?$", re.DOTALL)
_INJECT_HEAD_RE = re.compile(r"^\s*@INJECT(?:\s+(.*))?$", re.IGNORECASE)
_FENCE_RE = re.compile(r"```[^\n]*\n([\s\S]*?)```")

KNOWN_DECORATORS = frozenset({
    "activate",
    "dont_activate",
    "always_enabled",
    "generate_before",
    "generate_after",
    "render_before",
    "render_after",
    "initial_variables",
    "if",
    "private",
    "preload",
    "only_preload",
    "dont_preload",
    "preprocessing",
    "message_formatting",
    "iframe",
})
_DECORATOR_ALIASES = {
    name.replace("_", ""): name for name in KNOWN_DECORATORS
}
_DECORATOR_ALIASES.update({
    "initialvariables": "initial_variables",
    "dontactivate": "dont_activate",
    "alwaysenabled": "always_enabled",
    "generatebefore": "generate_before",
    "generateafter": "generate_after",
    "renderbefore": "render_before",
    "renderafter": "render_after",
})


class MarkerParseError(ValueError):
    """严格模式下的标记解析错误。"""


# ---------------------------------------------------------------- 通用小工具


def _entry_title(entry: Any) -> str:
    if isinstance(entry, dict):
        return str(entry.get("title") or entry.get("comment") or "")
    return str(getattr(entry, "title", "") or "")


def _entry_content(entry: Any) -> str:
    if isinstance(entry, dict):
        return str(entry.get("content") or "")
    return str(getattr(entry, "content", "") or "")


def _entry_order(entry: Any) -> int:
    value = entry.get("insert_order") if isinstance(entry, dict) else getattr(
        entry, "insert_order", 100
    )
    try:
        return int(value if value is not None else 100)
    except (TypeError, ValueError):
        return 100


def _entry_uid(entry: Any) -> Optional[int]:
    value = entry.get("uid") if isinstance(entry, dict) else getattr(entry, "uid", None)
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _as_int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    text = str(value or "").strip().strip("{}").strip()
    if re.match(r"^-?\d+$", text):
        return int(text)
    return None


def _unquote(text: Any) -> str:
    value = str(text or "").strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def _deep_merge(base: Dict[str, Any], extra: Dict[str, Any]) -> Dict[str, Any]:
    for key, value in (extra or {}).items():
        cur = base.get(key)
        if isinstance(cur, dict) and isinstance(value, dict):
            _deep_merge(cur, value)
        else:
            base[key] = copy.deepcopy(value)
    return base


def iter_entries(items: Any) -> Iterator[Any]:
    """展平“条目 / 条目表 / 多张表”的混合输入，产出单个条目。"""
    if items is None or isinstance(items, (str, bytes)):
        return
    if isinstance(items, dict):
        if "title" in items or "content" in items:
            yield items
        elif isinstance(items.get("table"), (list, tuple)):
            yield from iter_entries(items.get("table"))
        return
    if isinstance(items, (list, tuple, set)):
        for item in items:
            yield from iter_entries(item)
        return
    table = getattr(items, "table", None)
    if isinstance(table, (list, tuple)) and not hasattr(items, "content"):
        yield from iter_entries(table)
        return
    yield items


# ---------------------------------------------------------------- 标题标记


def parse_generate_marker(title: Any) -> Optional[Dict[str, Any]]:
    """解析标题开头的 ``[GENERATE:*]``；无标记返回 None。"""
    text = str(title or "")
    m = _GENERATE_RE.match(text)
    if not m:
        return None
    marker = m.group(1).strip()
    rest = m.group(2).strip()
    inner_match = re.match(r"^\[GENERATE\s*:\s*([^\]]*)\]$", marker, re.IGNORECASE)
    inner = inner_match.group(1).strip() if inner_match else ""
    parts = [part.strip() for part in inner.split(":")]
    first = parts[0] if parts else ""
    first_upper = first.upper()
    result: Dict[str, Any] = {
        "kind": "generate",
        "type": "generate",
        "mode": "unknown",
        "position": None,
        "index": None,
        "idx": None,
        "pattern": "",
        "regex": "",
        "flags": "",
        "valid": False,
        "raw": marker,
        "label": rest,
    }
    if first_upper == "REGEX":
        raw_pattern = ":".join(parts[1:]).strip() if len(parts) > 1 else ""
        match = re.match(r"^/([\s\S]*)/([A-Za-z]*)$", raw_pattern)
        if match:
            pattern, flags = match.group(1), match.group(2)
        else:
            pattern, flags = _unquote(raw_pattern), ""
        result.update({
            "mode": "regex",
            "position": "before",
            "pattern": pattern,
            "regex": pattern,
            "flags": flags,
            "regex_flags": flags,
            "case_insensitive": True if not flags else ("i" in flags),
            "valid": True,
        })
        return result
    if first_upper in ("BEFORE", "AFTER"):
        position = first_upper.lower()
        index = _as_int(parts[1]) if len(parts) > 1 else None
        if index is not None:
            result.update({"mode": "index", "position": position, "index": index, "idx": index, "valid": True})
        else:
            result.update({"mode": position, "position": position, "valid": True})
        return result
    index = _as_int(first)
    if index is not None:
        position = "before"
        for token in parts[1:]:
            if token.upper() in ("BEFORE", "AFTER"):
                position = token.lower()
                break
        result.update({"mode": "index", "position": position, "index": index, "idx": index, "valid": True})
        return result
    return result


def parse_render_marker(title: Any) -> Optional[Dict[str, Any]]:
    """解析标题开头的 ``[RENDER:*]``；无标记返回 None。"""
    text = str(title or "")
    m = _RENDER_RE.match(text)
    if not m:
        return None
    marker = m.group(1).strip()
    rest = m.group(2).strip()
    inner_match = re.match(r"^\[RENDER\s*:\s*([^\]]*)\]$", marker, re.IGNORECASE)
    inner = inner_match.group(1).strip() if inner_match else ""
    parts = [part.strip() for part in inner.split(":")]
    first = parts[0] if parts else ""
    first_upper = first.upper()
    result: Dict[str, Any] = {
        "kind": "render",
        "type": "render",
        "mode": "unknown",
        "position": None,
        "index": None,
        "idx": None,
        "valid": False,
        "raw": marker,
        "label": rest,
    }
    if first_upper in ("BEFORE", "AFTER"):
        position = first_upper.lower()
        index = _as_int(parts[1]) if len(parts) > 1 else None
        result.update({
            "mode": "index" if index is not None else position,
            "position": position,
            "index": index,
            "idx": index,
            "valid": True,
        })
        return result
    index = _as_int(first)
    if index is not None:
        position = "after"
        for token in parts[1:]:
            if token.upper() in ("BEFORE", "AFTER"):
                position = token.lower()
                break
        result.update({"mode": "index", "position": position, "index": index, "idx": index, "valid": True})
    return result


def is_initial_variables_title(title: Any) -> bool:
    return bool(INITIAL_TITLE_RE.search(str(title or "")))


def strip_title_markers(title: Any) -> str:
    """去掉标题里的结构标记，返回可作为触发词/展示名的纯文本。"""
    text = _TITLE_MARKER_RE.sub("", str(title or ""))
    text = INITIAL_TITLE_RE.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


def parse_title_markers(title: Any) -> Dict[str, Any]:
    return {
        "generate": parse_generate_marker(title),
        "render": parse_render_marker(title),
        "initial_variables": is_initial_variables_title(title),
        "plain": strip_title_markers(title),
    }


# ---------------------------------------------------------------- @@ 装饰器


def wrap_private(body: str) -> str:
    """为 ``@@private`` 条目内容包一层 EJS IIFE，避免顶层声明互相冲突。"""
    if not isinstance(body, str) or not body:
        return body
    return "<% (() => { %>" + body + "<% })(); %>"


def parse_decorators(content: Any) -> Dict[str, Any]:
    """解析条目开头连续的 ``@@`` 装饰器行并返回结构化结果。

    规则：
    - 仅消费内容开头连续的 ``@@xxx`` 行，遇到空行/普通文本即停止；
    - 未识别的 ``@@xxx`` 行丢弃并记入 ``dropped``；
    - ``@@@xxx`` 为转义写法，保留在正文并还原为 ``@@xxx``。
    """
    text = str(content or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    decorators: List[Dict[str, Any]] = []
    dropped: List[str] = []
    index = 0
    while index < len(lines):
        stripped = lines[index].strip()
        if not stripped.startswith("@@") or stripped.startswith("@@@"):
            break
        match = _DECORATOR_RE.match(stripped)
        if not match or match.group(1):
            break
        raw_name = match.group(2)
        canonical = raw_name.lower().replace("-", "_")
        canonical = _DECORATOR_ALIASES.get(canonical, canonical)
        args = (match.group(3) or "").strip()
        if canonical in KNOWN_DECORATORS:
            decorators.append({
                "name": canonical,
                "args": args,
                "raw": stripped,
            })
        else:
            dropped.append(stripped)
        index += 1

    body_lines = lines[index:]
    for i, line in enumerate(body_lines):
        stripped = line.lstrip()
        if stripped.startswith("@@@"):
            indent = line[: len(line) - len(stripped)]
            body_lines[i] = indent + "@@" + stripped[3:]
    body = "\n".join(body_lines)
    names = [item["name"] for item in decorators]
    private = "private" in names
    condition = None
    for item in decorators:
        if item["name"] == "if":
            condition = item["args"]
            break
    return {
        "decorators": decorators,
        "names": names,
        "dropped": dropped,
        "body": body,
        "private": private,
        "condition": condition,
        "processed_body": wrap_private(body) if private else body,
        "flags": {name: True for name in names},
    }


def has_decorator(parsed_or_content: Any, name: str) -> bool:
    """辅助判断：接受 parse_decorators 结果或原始内容字符串。"""
    if isinstance(parsed_or_content, dict):
        names = parsed_or_content.get("names")
        if isinstance(names, list):
            return name in names
        names = parsed_or_content.get("decorator_names")
        if isinstance(names, list):
            return name in names
        return bool((parsed_or_content.get("flags") or {}).get(name))
    return name in parse_decorators(parsed_or_content)["names"]


# ---------------------------------------------------------------- InitialVariables


def load_initial_variables(text: Any) -> Tuple[Dict[str, Any], Optional[str]]:
    """安全解析 initial 变量，返回 ``(dict, error)``，永不抛异常。"""
    try:
        if isinstance(text, dict):
            return json_safe(copy.deepcopy(text)), None
        if not isinstance(text, str):
            return {}, "初始变量内容不是字符串"
        raw = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
        if len(raw.encode("utf-8")) > MAX_INITIAL_BYTES:
            return {}, "初始变量内容超过 %d 字节" % MAX_INITIAL_BYTES
        decorators = parse_decorators(raw)
        body = decorators["body"]
        body = re.sub(r"^\s*\[InitialVariables\]\s*", "", body, flags=re.IGNORECASE)
        fences = _FENCE_RE.findall(body)
        if fences:
            body = "\n".join(fences)
        body = body.strip().lstrip("\ufeff").strip()
        if not body:
            return {}, None
        parsed: Any = None
        json_error: Optional[Exception] = None
        try:
            parsed = json.loads(body)
        except Exception as exc:  # noqa: BLE001 - 回退 YAML
            json_error = exc
        if json_error is not None:
            if yaml is None:
                return {}, "初始变量不是合法 JSON 且缺少 PyYAML"
            try:
                parsed = yaml.safe_load(body)
            except Exception as exc:  # noqa: BLE001 - YAML 也可能抛多种错误
                return {}, "初始变量解析失败：%s" % exc
        if not isinstance(parsed, dict):
            return {}, "初始变量顶层必须是对象"
        return json_safe(parsed), None
    except Exception as exc:  # noqa: BLE001 - 解析失败不能阻断生成
        return {}, "初始变量解析失败：%s" % exc


def parse_initial_variables(text: Any, *, strict: bool = False) -> Dict[str, Any]:
    """解析 ``[InitialVariables]`` / ``@@initial_variables`` 内容。

    默认安全返回 ``{}``；``strict=True`` 时非法内容抛 ``MarkerParseError``。
    """
    data, error = load_initial_variables(text)
    if error:
        if strict:
            raise MarkerParseError(error)
        return {}
    return data


# ---------------------------------------------------------------- @INJECT


def _split_inject_args(args: str) -> List[str]:
    items: List[str] = []
    buf: List[str] = []
    quote: Optional[str] = None
    escaped = False
    for ch in args or "":
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            buf.append(ch)
            continue
        if quote:
            if ch == quote:
                quote = None
            else:
                buf.append(ch)
            continue
        if ch in ("'", '"'):
            quote = ch
            continue
        if ch == ",":
            items.append("".join(buf).strip())
            buf = []
            continue
        buf.append(ch)
    if buf or items:
        items.append("".join(buf).strip())
    return [item for item in items if item]


def _parse_regex_literal(raw: str) -> Tuple[str, str]:
    value = str(raw or "").strip()
    match = re.match(r"^/([\s\S]*)/([A-Za-z]*)$", value)
    if match:
        return match.group(1), match.group(2)
    return _unquote(value), ""


def parse_inject(content: Any) -> Optional[Dict[str, Any]]:
    """解析条目开头的 ``@INJECT`` 行；无该行返回 None。"""
    text = str(content or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    if start >= len(lines):
        return None
    first_line = lines[start].strip()
    match = _INJECT_HEAD_RE.match(first_line)
    if not match:
        return None
    args_text = (match.group(1) or "").strip()
    raw_params: Dict[str, str] = {}
    for token in _split_inject_args(args_text):
        if "=" not in token:
            continue
        key, value = token.split("=", 1)
        key = key.strip().lower()
        if key:
            raw_params[key] = value.strip()
    errors: List[str] = []
    pos = None
    if "pos" in raw_params:
        pos = _as_int(_unquote(raw_params["pos"]))
        if pos is None:
            errors.append("pos 必须是整数")
    index = None
    if "index" in raw_params:
        index = _as_int(_unquote(raw_params["index"]))
        if index is None:
            errors.append("index 必须是整数")
    target = _unquote(raw_params.get("target", "")).lower() or None
    if target is not None and target not in ("system", "user", "assistant"):
        errors.append("target 非法")
    role_raw = _unquote(raw_params.get("role", "")).lower()
    role = role_raw or "system"
    if role not in ("system", "user", "assistant"):
        errors.append("role 非法")
        role = "system"
    at_raw = _unquote(raw_params.get("at", "")).lower()
    at = at_raw or "before"
    if at not in ("before", "after"):
        errors.append("at 非法")
        at = "before"
    regex_text = raw_params.get("regex", raw_params.get("pattern", ""))
    pattern, regex_flags = _parse_regex_literal(regex_text)
    mode = None
    if pos is not None:
        mode = "pos"
    elif target is not None:
        mode = "target"
    elif pattern:
        mode = "regex"
    body = "\n".join(lines[start + 1:])
    return {
        "kind": "inject",
        "type": "inject",
        "mode": mode,
        "pos": pos,
        "target": target,
        "index": index,
        "at": at,
        "role": role,
        "regex": pattern,
        "pattern": pattern,
        "regex_flags": regex_flags,
        "flags": regex_flags,
        "case_insensitive": True if not regex_flags else ("i" in regex_flags),
        "raw": first_line,
        "body": body,
        "params": raw_params,
        "errors": errors,
        "valid": bool(mode is not None and not errors),
    }


# ---------------------------------------------------------------- 综合解析


def parse_entry(
    entry: Any = None,
    content: Optional[str] = None,
    *,
    title: Optional[str] = None,
) -> Dict[str, Any]:
    """解析单条世界书条目：标题标记 + 装饰器 + @INJECT + initial 内容。

    支持传 ``LoreEntry`` / dict（``title``/``content``）；也支持
    ``parse_entry(title, content)`` 两个字符串参数或 ``title=...`` 关键字。
    """
    if title is not None:
        title_text = str(title)
        if content is not None:
            content_text = str(content)
        elif entry is None:
            content_text = ""
        elif isinstance(entry, str):
            content_text = entry
        else:
            content_text = _entry_content(entry)
    elif isinstance(entry, str) and content is not None:
        title_text = entry
        content_text = content
    elif isinstance(entry, str) and content is None:
        title_text = entry
        content_text = ""
    elif entry is not None:
        title_text = _entry_title(entry)
        content_text = _entry_content(entry) if content is None else content
    else:
        title_text = ""
        content_text = content or ""
    title = str(title_text or "")
    content_text = str(content_text or "")

    decorators = parse_decorators(content_text)
    names = decorators["names"]
    body_after_decorators = decorators["body"]
    inject = parse_inject(body_after_decorators)
    body = inject["body"] if inject is not None else body_after_decorators
    private = bool(decorators["private"])
    processed_body = wrap_private(body) if private else body

    generate = parse_generate_marker(title)
    if generate is None:
        if "generate_before" in names:
            generate = {
                "kind": "generate", "mode": "before", "position": "before",
                "index": None, "pattern": "", "regex": "", "flags": "",
                "valid": True, "raw": "@@generate_before", "label": "",
                "source": "decorator",
            }
        elif "generate_after" in names:
            generate = {
                "kind": "generate", "mode": "after", "position": "after",
                "index": None, "pattern": "", "regex": "", "flags": "",
                "valid": True, "raw": "@@generate_after", "label": "",
                "source": "decorator",
            }
    render = parse_render_marker(title)
    if render is None:
        if "render_before" in names:
            render = {
                "kind": "render", "mode": "before", "position": "before",
                "index": None, "valid": True, "raw": "@@render_before",
                "label": "", "source": "decorator",
            }
        elif "render_after" in names:
            render = {
                "kind": "render", "mode": "after", "position": "after",
                "index": None, "valid": True, "raw": "@@render_after",
                "label": "", "source": "decorator",
            }

    is_initial = is_initial_variables_title(title) or "initial_variables" in names
    initial: Optional[Dict[str, Any]] = None
    initial_error: Optional[str] = None
    if is_initial:
        initial, initial_error = load_initial_variables(body_after_decorators)

    if is_initial:
        kind = "initial"
    elif generate is not None:
        kind = "generate"
    elif render is not None:
        kind = "render"
    elif inject is not None:
        kind = "inject"
    else:
        kind = "normal"

    return {
        "title": title,
        "title_plain": strip_title_markers(title),
        "content": content_text,
        "kind": kind,
        "type": kind,
        "generate": generate,
        "render": render,
        "initial": initial,
        "initial_variables": initial,
        "initial_error": initial_error,
        "inject": inject,
        "decorators": decorators["decorators"],
        "decorator_names": names,
        "dropped_decorators": decorators["dropped"],
        "decorator_flags": decorators["flags"],
        "private": private,
        "condition": decorators["condition"],
        "body": body,
        "processed_body": processed_body,
    }


def collect_entries(items: Any) -> List[Dict[str, Any]]:
    """解析一组条目/表；单条异常不影响其它条目。"""
    out: List[Dict[str, Any]] = []
    for entry in iter_entries(items):
        try:
            parsed = parse_entry(entry)
        except Exception:  # noqa: BLE001 - 解析失败跳过，不阻断生成
            continue
        parsed = dict(parsed)
        parsed["order"] = _entry_order(entry)
        parsed["uid"] = _entry_uid(entry)
        out.append(parsed)
    return out


def collect_initial_variables(items: Any) -> Tuple[Dict[str, Any], List[str]]:
    """从多张条目表收集 ``[InitialVariables]``/``@@initial_variables`` 并深合并。"""
    merged: Dict[str, Any] = {}
    errors: List[str] = []
    for parsed in collect_entries(items):
        if parsed.get("initial") is None:
            continue
        if parsed.get("initial_error"):
            errors.append("%s: %s" % (parsed.get("title") or "(无标题)", parsed["initial_error"]))
            continue
        try:
            _deep_merge(merged, parsed["initial"])
        except Exception as exc:  # noqa: BLE001
            errors.append("%s: %s" % (parsed.get("title") or "(无标题)", exc))
    return merged, errors


# 语义别名，便于调用方按文档术语使用
extract_initial_variables = collect_initial_variables


def collect_generate_entries(items: Any) -> List[Dict[str, Any]]:
    """收集带 ``[GENERATE:*]`` / ``@@generate_*`` 的条目（按 order 稳定排序）。"""
    found: List[Tuple[int, int, Dict[str, Any]]] = []
    for idx, parsed in enumerate(collect_entries(items)):
        generate = parsed.get("generate")
        if not generate:
            continue
        found.append((int(parsed.get("order", 100)), idx, {
            "title": parsed.get("title", ""),
            "title_plain": parsed.get("title_plain", ""),
            "category": generate.get("mode"),
            "mode": generate.get("mode"),
            "position": generate.get("position"),
            "index": generate.get("index"),
            "regex": generate.get("regex", ""),
            "pattern": generate.get("pattern", ""),
            "flags": generate.get("flags", ""),
            "order": parsed.get("order", 100),
            "uid": parsed.get("uid"),
            "content": parsed.get("processed_body", ""),
            "template": parsed.get("processed_body", ""),
            "decorators": parsed.get("decorator_names", []),
            "condition": parsed.get("condition"),
            "private": parsed.get("private", False),
            "generate": generate,
        }))
    found.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in found]


def collect_render_entries(
    items: Any, position: Optional[str] = None
) -> List[Dict[str, Any]]:
    """收集带 ``[RENDER:*]`` / ``@@render_*`` 的条目（可按 position 过滤）。"""
    found: List[Tuple[int, int, Dict[str, Any]]] = []
    for idx, parsed in enumerate(collect_entries(items)):
        render = parsed.get("render")
        if not render:
            continue
        pos = render.get("position")
        if position is not None and pos != position:
            continue
        found.append((int(parsed.get("order", 100)), idx, {
            "title": parsed.get("title", ""),
            "title_plain": parsed.get("title_plain", ""),
            "position": pos,
            "index": render.get("index"),
            "order": parsed.get("order", 100),
            "uid": parsed.get("uid"),
            "content": parsed.get("processed_body", ""),
            "template": parsed.get("processed_body", ""),
            "decorators": parsed.get("decorator_names", []),
            "condition": parsed.get("condition"),
            "private": parsed.get("private", False),
            "render": render,
        }))
    found.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in found]


def collect_inject_entries(items: Any) -> List[Dict[str, Any]]:
    """收集 ``@INJECT`` 条目，按类型（pos > target > regex）→ 位置 → order 排序。"""
    found: List[Tuple[int, int, int, Dict[str, Any]]] = []
    type_rank = {"pos": 0, "target": 1, "regex": 2}
    for idx, parsed in enumerate(collect_entries(items)):
        inject = parsed.get("inject")
        if not inject:
            continue
        position_key = (
            inject.get("pos") if inject.get("pos") is not None
            else inject.get("index")
        )
        if not isinstance(position_key, int):
            position_key = 0
        sort_key = (
            type_rank.get(inject.get("mode"), 9),
            position_key,
            int(parsed.get("order", 100)),
        )
        found.append((sort_key[0], sort_key[1], sort_key[2], {
            "title": parsed.get("title", ""),
            "order": parsed.get("order", 100),
            "uid": parsed.get("uid"),
            "content": parsed.get("processed_body", ""),
            "template": parsed.get("processed_body", ""),
            "inject": inject,
            "valid": bool(inject.get("valid")),
        }))
    found.sort(key=lambda item: (item[0], item[1], item[2]))
    return [item[3] for item in found]


def collect_preprocessing_entries(items: Any) -> List[Dict[str, Any]]:
    """收集 ``@@preprocessing`` 条目，按 (order, idx) 排序。

    这类条目在触发判断之前执行模板，其输出可作为后续激活/注入的数据源。
    返回字段与 ``collect_generate_entries`` 基本一致，便于统一处理。
    """
    found: List[Tuple[int, int, Dict[str, Any]]] = []
    for idx, parsed in enumerate(collect_entries(items)):
        names = parsed.get("decorator_names") or []
        if "preprocessing" not in names:
            continue
        found.append((int(parsed.get("order", 100)), idx, {
            "title": parsed.get("title", ""),
            "title_plain": parsed.get("title_plain", ""),
            "category": "preprocessing",
            "mode": "preprocessing",
            "position": "before",
            "index": None,
            "regex": False,
            "pattern": "",
            "flags": "",
            "order": parsed.get("order", 100),
            "uid": parsed.get("uid"),
            "content": parsed.get("processed_body", ""),
            "template": parsed.get("processed_body", ""),
            "decorators": list(names),
            "condition": parsed.get("condition"),
            "private": bool(parsed.get("private")),
            "generate": parsed.get("generate"),
        }))
    found.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in found]


# 兼容别名（上游文档/调用方可能使用不同命名）
parse_inject_line = parse_inject
parse_inject_marker = parse_inject
parse_lore_marker = parse_entry
