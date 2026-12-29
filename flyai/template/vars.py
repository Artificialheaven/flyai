"""模板变量路径与 ops 校验。

客户端只回传“改了什么”，服务端按白名单重新校验后写入；任何越权/超限
的 op 都整体拒绝，避免出现一半生效的副作用。

作用域：
- ``local`` / ``message`` / ``global``：服务端持久化（按调用方落盘）；
- ``initial``：``[InitialVariables]`` 初值，默认只读校验、不落盘；调用方若
  显式传入 ``initial`` 字典，则校验通过后同步写回该字典（仍不自动持久化）；
- ``cache``：单次渲染期临时变量，客户端不会回传写 op；若收到则只做路径/值
  合法性校验并忽略，不报错。
"""

from __future__ import annotations

import copy
import json
import math
import re
from typing import Any, Dict, List, Optional, Set, Tuple

MAX_OPS = 500
MAX_PATH_CHARS = 512
MAX_PART_CHARS = 64
MAX_DEPTH = 8
MAX_VALUE_BYTES = 64 * 1024

_FORBIDDEN = {"__proto__", "constructor", "prototype"}
_BAD_CHARS = re.compile(r"[/\\\x00-\x1f]")
PERSISTED_SCOPES = ("message", "local", "global")
SCOPES = ("message", "local", "global", "initial", "cache")
# 客户端/模板侧 setvar 的 flags；nx=仅不存在时写入，xx=仅已存在时写入。
# n/nxs/xxs 作为兼容别名接受（s 视为静默后缀），服务端只做校验与保守处理。
_ALLOWED_FLAGS = {"nx", "xx", "n", "nxs", "xxs"}
_OP_ALIASES = {
    "set": "vars.set",
    "unset": "vars.unset",
    "inc": "vars.inc",
    "dec": "vars.dec",
    "merge": "vars.merge",
}


class TemplateOpError(ValueError):
    """非法的 op：调用方转 400 / 丢弃该条，不落任何变量。"""


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def split_path(path: Any) -> List[str]:
    text = _text(path)
    if not text or len(text) > MAX_PATH_CHARS:
        raise TemplateOpError("变量路径为空或过长")
    parts: List[str] = []
    for raw in text.replace("[", ".").replace("]", ".").split("."):
        part = raw.strip().strip("'\"")
        if not part:
            continue
        if len(part) > MAX_PART_CHARS:
            raise TemplateOpError("变量路径段过长")
        if part in _FORBIDDEN:
            raise TemplateOpError("变量路径包含保留字段")
        if _BAD_CHARS.search(part):
            raise TemplateOpError("变量路径包含非法字符")
        parts.append(part)
    if not parts:
        raise TemplateOpError("变量路径为空")
    if len(parts) > MAX_DEPTH:
        raise TemplateOpError("变量路径过深")
    return parts


def _canonical_value(value: Any) -> Any:
    try:
        text = json.dumps(value, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        raise TemplateOpError("变量值不是合法 JSON")
    if len(text.encode("utf-8")) > MAX_VALUE_BYTES:
        raise TemplateOpError("单个变量值超过 64KB")
    return json.loads(text)


def json_safe(value: Any) -> Any:
    """转换为可 JSON 序列化的值；用于上下文下发，避免异常类型破坏 SSE。"""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [json_safe(v) for v in value]
    return str(value)


def get_path(root: Dict[str, Any], parts: List[str]) -> Any:
    cur: Any = root
    for part in parts:
        if isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
    return cur


def has_path(root: Dict[str, Any], parts: List[str]) -> bool:
    """区分“路径不存在”和“值为 null”。"""
    cur: Any = root
    for part in parts:
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return False
    return True


def set_path(root: Dict[str, Any], parts: List[str], value: Any) -> None:
    cur: Any = root
    for part in parts[:-1]:
        nxt = cur.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[part] = nxt
        cur = nxt
    cur[parts[-1]] = value


def unset_path(root: Dict[str, Any], parts: List[str]) -> None:
    cur: Any = root
    for part in parts[:-1]:
        cur = cur.get(part) if isinstance(cur, dict) else None
        if not isinstance(cur, dict):
            return
    if isinstance(cur, dict):
        cur.pop(parts[-1], None)


def deep_merge_path(target: Any, incoming: Any) -> Any:
    """把 incoming 深合并进 target（两者均为 dict 时递归，否则覆盖）。"""
    if not isinstance(target, dict) or not isinstance(incoming, dict):
        return copy.deepcopy(incoming)
    for key, value in incoming.items():
        cur = target.get(key)
        if isinstance(cur, dict) and isinstance(value, dict):
            deep_merge_path(cur, value)
        else:
            target[key] = copy.deepcopy(value)
    return target


def _number(value: Any, what: str) -> float:
    if isinstance(value, bool):
        raise TemplateOpError("%s 必须是数字" % what)
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        raise TemplateOpError("%s 必须是数字" % what)
    if not math.isfinite(number):
        raise TemplateOpError("%s 必须是有限数字" % what)
    if number.is_integer() and abs(number) < 1e15:
        return int(number)
    return number


def _scope(raw: Dict[str, Any], default_scope: str) -> str:
    scope = _text(raw.get("scope")) or _text(default_scope) or "message"
    if scope not in SCOPES:
        raise TemplateOpError("不支持的变量作用域")
    return scope


def _parse_flags(raw: Dict[str, Any]) -> Set[str]:
    value = raw.get("flags")
    if value is None:
        return set()
    if isinstance(value, str):
        tokens = [t for t in re.split(r"[\s,|]+", value.strip()) if t]
    elif isinstance(value, (list, tuple)):
        tokens = []
        for item in value:
            if not isinstance(item, str):
                raise TemplateOpError("flags 必须是字符串")
            tokens.extend(t for t in re.split(r"[\s,|]+", item.strip()) if t)
    else:
        raise TemplateOpError("flags 必须是字符串")
    out: Set[str] = set()
    for token in tokens:
        lowered = token.lower()
        if lowered not in _ALLOWED_FLAGS:
            raise TemplateOpError("不支持的 flags：%s" % token)
        out.add(lowered)
    if (out & {"nx", "nxs"}) and (out & {"xx", "xxs"}):
        raise TemplateOpError("flags 不能同时指定 nx 与 xx")
    return out


def _deep_merge_into(base: Dict[str, Any], extra: Dict[str, Any]) -> Dict[str, Any]:
    for key, value in (extra or {}).items():
        cur = base.get(key)
        if isinstance(cur, dict) and isinstance(value, dict):
            _deep_merge_into(cur, value)
        else:
            base[key] = copy.deepcopy(value)
    return base


def apply_ops(
    ops: Any,
    *,
    local: Dict[str, Any],
    message: Dict[str, Any],
    global_vars: Dict[str, Any],
    default_scope: str = "message",
    initial: Optional[Dict[str, Any]] = None,
    cache: Optional[Dict[str, Any]] = None,
    dry_run: bool = False,
) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]:
    """按顺序应用变量 ops；返回 (local, message, global)。

    整个过程在深拷贝上进行：任何一条非法都会抛 ``TemplateOpError``，调用方
    不应写入任何结果，原有变量对象也不会被半途修改。
    ``initial`` / ``cache`` 仅在调用方显式传入字典时在成功后回写；否则只做
    合法性校验并忽略（兼容只读/临时作用域）。
    """
    if ops is None:
        ops = []
    if not isinstance(ops, list):
        raise TemplateOpError("ops 必须是数组")
    if len(ops) > MAX_OPS:
        raise TemplateOpError("单次提交的 ops 过多")
    local_out = copy.deepcopy(dict(local or {}))
    message_out = copy.deepcopy(dict(message or {}))
    global_out = copy.deepcopy(dict(global_vars or {}))
    initial_out = copy.deepcopy(initial) if isinstance(initial, dict) else {}
    cache_out = copy.deepcopy(cache) if isinstance(cache, dict) else {}

    for raw in ops:
        if not isinstance(raw, dict):
            raise TemplateOpError("op 必须是对象")
        raw_name = _text(raw.get("op") or raw.get("type"))
        name = _OP_ALIASES.get(raw_name, raw_name)
        if not name:
            raise TemplateOpError("不支持的 op：空")
        scope = _scope(raw, default_scope)
        flags = _parse_flags(raw)
        parts = split_path(raw.get("path") or raw.get("name"))
        op_dry = bool(dry_run or raw.get("dryRun") or raw.get("dry_run"))

        if scope in ("initial", "cache"):
            target = initial_out if scope == "initial" else cache_out
        else:
            target = {
                "local": local_out,
                "message": message_out,
                "global": global_out,
            }[scope]

        exists = has_path(target, parts)
        skip_condition = (
            bool(flags & {"nx", "nxs"}) and exists
        ) or (
            bool(flags & {"xx", "xxs"}) and not exists
        )

        if name in ("vars.set", "vars.merge"):
            if "value" not in raw:
                raise TemplateOpError("vars.set 缺少 value")
            value = _canonical_value(raw.get("value"))
            merge = name == "vars.merge" or bool(raw.get("merge"))
            if name == "vars.merge" and not isinstance(value, dict):
                raise TemplateOpError("vars.merge 需要对象值")
            if skip_condition or op_dry:
                continue
            if merge and isinstance(value, dict):
                current = get_path(target, parts)
                if isinstance(current, dict):
                    deep_merge_path(current, value)
                else:
                    set_path(target, parts, value)
            else:
                set_path(target, parts, value)
        elif name == "vars.unset":
            if skip_condition or op_dry:
                continue
            unset_path(target, parts)
        elif name in ("vars.inc", "vars.dec"):
            current = get_path(target, parts)
            if current is None:
                current = 0
            current_num = _number(current, "当前变量")
            delta = _number(raw.get("delta", 1), "delta")
            if name == "vars.dec":
                delta = -delta
            value = _number(current_num + delta, "计算结果")
            if skip_condition or op_dry:
                continue
            set_path(target, parts, value)
        else:
            raise TemplateOpError("不支持的 op：%s" % (raw_name or name or "空"))

    if isinstance(initial, dict):
        initial.clear()
        initial.update(initial_out)
    if isinstance(cache, dict):
        cache.clear()
        cache.update(cache_out)
    return local_out, message_out, global_out
