"""酒馆卡 MVU（Magic Variable Update）的原生实现。

SillyTavern 的 MVU 扩展靠卡内 JavaScript 解析变量更新；本项目**绝不执行**
卡内 JS，只用原生代码实现同一套数据语义：

- InitVar：从角色卡 ``table`` 中标题含 ``[InitVar]`` 的条目提取 YAML，去
  code fence 后深合并为初始 ``stat_data``；读取后剔除 ``$meta`` /
  ``$__META_EXTENSIBLE__$`` 并保留结构保护信息；
- 更新：从助手消息提取 ``<UpdateVariable>`` 块，同时支持
  ``<JSONPatch>``（RFC 6902 及 delta/insert 扩展）与上游
  ``_.set/_.add/_.assign/_.remove`` 命令（含 VWD ``[值, 条件]`` 与
  ``$meta.strictSet`` 语义）；
- **原子应用**：一个更新块内任一 op 失败则整块丢弃并返回 warning，不半更新；
- 数据信封：每轮生成 ``delta_data``（路径→old/new/reason）与
  ``display_data``（``旧值->新值(原因)``），消息快照同步保存
  ``stat_data/display_data/delta_data/initialized_lorebooks``；
- 路径归一化：``/stat_data/x``、``/x`` 与点路径 ``stat_data.x`` 都落到
  ``stat_data`` 根上；
- prompt 侧兜底：``<UpdateVariable>`` 块只从发给模型的副本中剥离，存储原文
  保留给展示侧正则渲染（卡内脚本 3/4 依赖它做美化）。

宏 ``{{format_message_variable::stat_data.<path>}}`` 由 ``tavern.py`` 展开。
"""

from __future__ import annotations

import copy
import json
import re
import textwrap
from typing import Any, Dict, List, Optional, Sequence, Tuple

from ..tavern import lenient_json_loads

try:  # PyYAML 在 requirements.txt 中固定版本；缺失时 MVU 自动降级为禁用
    import yaml  # type: ignore
except Exception:  # pragma: no cover - 环境缺 YAML
    yaml = None  # type: ignore

MAX_INIT_YAML = 256 * 1024
MAX_UPDATE_BLOCK = 512 * 1024
MAX_UPDATE_BLOCKS = 32

_INITVAR_TITLE_RE = re.compile(r"\[InitVar\]", re.IGNORECASE)
# 部分酒馆卡把 MVU 声明放在世界书条目标题里（如 [mvu_update]变量输出格式），
# 而不是 [InitVar] 条目或 regex_scripts；标题命中即说明这张卡声明了 MVU。
_MVU_DECL_TITLE_RE = re.compile(r"\[(?:InitVar|mvu_update)\]", re.IGNORECASE)
_FENCE_RE = re.compile(r"```[^\n]*\n([\s\S]*?)```")
_UPDATE_RE = re.compile(
    r"<UpdateVariable\b[^>]*>([\s\S]*?)</UpdateVariable\s*>", re.IGNORECASE
)
_PATCH_TAG_RE = re.compile(r"<JSONPatch\b[^>]*>([\s\S]*?)</JSONPatch\s*>", re.IGNORECASE)
# 内联初值：开场白里的 <InitVar>…</InitVar>（可能被 <UpdateVariable> 包住）
_INLINE_INIT_RE = re.compile(
    r"<InitVar\b[^>]*>([\s\S]*?)</InitVar\s*>", re.IGNORECASE
)


class PatchError(ValueError):
    """JSON Patch / MVU 命令应用失败（整块更新将被丢弃）。"""


class _SkipOp(Exception):
    """单条命令无效时跳过该命令（不丢弃整个更新块）。"""



# ---- $meta / 结构保护元数据 ----

_META_KEY = "$meta"
_EXTENSIBLE_KEY = "$__META_EXTENSIBLE__$"


def _meta_key(parts: Sequence[Any]) -> str:
    """把路径段编码成 meta 表键（JSON Pointer 风格，根为空串）。"""
    if not parts:
        return ""
    return "/" + "/".join(
        str(p).replace("~", "~0").replace("/", "~1") for p in parts
    )


def _display_path(parts: Sequence[Any]) -> str:
    """把路径段格式化为展示/日志用路径：a.b[0].c。"""
    out = ""
    for part in parts:
        if isinstance(part, int):
            out += "[%d]" % part
        else:
            if out:
                out += "."
            out += str(part)
    return out


_DISPLAY_PATH_RE = re.compile(r"([^\[\].]+)|\[(\d+)\]")


def _parse_display_path(path: str) -> List[Any]:
    """把 ``_display_path`` 的文本格式还原成路径段（a.b[0] → ['a','b',0]）。"""
    parts: List[Any] = []
    for match in _DISPLAY_PATH_RE.finditer(path or ""):
        if match.group(1) is not None:
            parts.append(match.group(1))
        else:
            parts.append(int(match.group(2)))
    return parts


def _is_vwd_value(value: Any) -> bool:
    """上游 ValueWithDescription：``[值, 说明]``，元素 0 不是数组。"""
    return (
        isinstance(value, list)
        and len(value) == 2
        and isinstance(value[1], str)
        and not isinstance(value[0], list)
    )


def _display_text(old: Any, new: Any, reason: str = "") -> str:
    """上游 display_data 叶子文本：``旧->新 (原因)``，无原因保留尾随空格。"""
    text = "%s->%s %s" % (_fmt_display(old), _fmt_display(new),
                          ("(%s)" % reason) if reason else "")
    return text


def _set_nested_path(tree: Dict[str, Any], parts: Sequence[Any],
                     value: Any) -> None:
    """按路径把值写入嵌套树（必要时补建中间容器）。"""
    if not parts:
        return
    cur: Any = tree
    for i, part in enumerate(parts[:-1]):
        nxt = parts[i + 1]
        want_list = isinstance(nxt, int)
        if isinstance(part, int):
            if not isinstance(cur, list):
                return
            while len(cur) <= part:
                cur.append(None)
            if not isinstance(cur[part], (dict, list)):
                cur[part] = [] if want_list else {}
            cur = cur[part]
        else:
            if not isinstance(cur, dict):
                return
            if not isinstance(cur.get(part), (dict, list)):
                cur[part] = [] if want_list else {}
            cur = cur[part]
    last = parts[-1]
    if isinstance(last, int):
        if isinstance(cur, list):
            while len(cur) <= last:
                cur.append(None)
            cur[last] = value
    elif isinstance(cur, dict):
        cur[last] = value


def _record_meta(meta_paths: Dict[str, Any], parts: Sequence[Any],
                 entry: Any) -> None:
    if not isinstance(entry, dict):
        return
    key = _meta_key(parts)
    cur = meta_paths.get(key)
    if isinstance(cur, dict):
        merged = copy.deepcopy(cur)
        deep_merge(merged, copy.deepcopy(entry))
        meta_paths[key] = merged
    else:
        meta_paths[key] = copy.deepcopy(entry)


def _mark_extensible(meta_paths: Dict[str, Any], parts: Sequence[Any],
                     value: bool) -> None:
    key = _meta_key(parts)
    entry = meta_paths.get(key)
    if not isinstance(entry, dict):
        entry = {}
        meta_paths[key] = entry
    entry["extensible"] = bool(value)


def _strip_meta_tree(value: Any, prefix: List[Any],
                     meta_paths: Dict[str, Any]) -> Any:
    """递归移除 ``$meta`` / ``$__META_EXTENSIBLE__$`` 并记录保护信息。

    返回清理后的副本；``meta_paths`` 以编码路径为键记录 ``$meta`` 内容与
    数组可扩展标记。数组/对象里形如 ``{"$__META_EXTENSIBLE__$": true}``
    的标记元素会被移除并记为该容器的 ``extensible``。
    """
    if isinstance(value, dict):
        out = {}
        raw_meta = value.get(_META_KEY)
        if isinstance(raw_meta, dict):
            _record_meta(meta_paths, prefix, raw_meta)
        for key, item in value.items():
            if key == _META_KEY:
                continue
            if key == _EXTENSIBLE_KEY:
                _mark_extensible(meta_paths, prefix, bool(item))
                continue
            out[key] = _strip_meta_tree(item, prefix + [key], meta_paths)
        return out
    if isinstance(value, list):
        out_list: List[Any] = []
        idx = 0
        for item in value:
            if isinstance(item, dict) and _EXTENSIBLE_KEY in item:
                _mark_extensible(meta_paths, prefix, bool(item.get(_EXTENSIBLE_KEY)))
                rest = {
                    k: v for k, v in item.items() if k != _EXTENSIBLE_KEY
                }
                if rest:
                    out_list.append(
                        _strip_meta_tree(rest, prefix + [idx], meta_paths)
                    )
                    idx += 1
                continue
            if isinstance(item, str) and item == _EXTENSIBLE_KEY:
                _mark_extensible(meta_paths, prefix, True)
                continue
            out_list.append(_strip_meta_tree(item, prefix + [idx], meta_paths))
            idx += 1
        return out_list
    return copy.deepcopy(value)


def _new_meta() -> Dict[str, Any]:
    return {"paths": {}, "strictSet": False}


def _merge_meta_into(target: Dict[str, Any], extra: Dict[str, Any]) -> None:
    """把新解析出的 meta（paths/strictSet）合并进已有 meta。"""
    if not isinstance(extra, dict):
        return
    if not isinstance(target.get("paths"), dict):
        target["paths"] = {}
    for key, entry in (extra.get("paths") or {}).items():
        if isinstance(entry, dict):
            cur = target["paths"].get(key)
            if isinstance(cur, dict):
                merged = copy.deepcopy(cur)
                deep_merge(merged, copy.deepcopy(entry))
                target["paths"][key] = merged
            else:
                target["paths"][key] = copy.deepcopy(entry)
    if extra.get("strictSet"):
        target["strictSet"] = True


def _meta_paths_of(meta: Any) -> Dict[str, Any]:
    if not isinstance(meta, dict):
        return {}
    paths = meta.get("paths")
    if isinstance(paths, dict):
        return paths
    # 容忍直接传入单个对象保护描述（如 {"extensible": False}）
    if any(k in meta for k in ("extensible", "required",
                               "recursiveExtensible", "$meta")):
        return {"": meta}
    return {}


def _effective_meta(meta: Any, parts: Sequence[Any]) -> Dict[str, Any]:
    """取某路径生效的 meta：最近祖先的 recursiveExtensible 继承 + 本级条目。"""
    paths = _meta_paths_of(meta)
    out: Dict[str, Any] = {}
    if not paths:
        return out
    for i in range(1, len(parts) + 1):
        entry = paths.get(_meta_key(parts[: i - 1]))
        if isinstance(entry, dict) and entry.get("recursiveExtensible"):
            if "extensible" in entry:
                out["extensible"] = entry.get("extensible")
    direct = paths.get(_meta_key(parts))
    if isinstance(direct, dict):
        out.update(direct)
    return out


def _dict_extensible(meta: Any, parts: Sequence[Any], default: bool = True) -> bool:
    eff = _effective_meta(meta, parts)
    if "extensible" in eff:
        return bool(eff["extensible"])
    return default


def _list_extensible(meta: Any, parts: Sequence[Any]) -> bool:
    paths = _meta_paths_of(meta)
    eff = _effective_meta(meta, parts)
    if "extensible" in eff:
        return bool(eff["extensible"])
    # 有 $meta 声明但没给 extensible、或只带数组标记时默认不可增删；
    # 从未声明元数据的数组保持旧行为（可增删）。
    if _meta_key(parts) in paths:
        return False
    return True


def _check_dict_add(meta: Any, parent_parts: Sequence[Any], key: Any) -> None:
    if not _dict_extensible(meta, parent_parts):
        raise PatchError("对象不可扩展，不能新增键：%r" % (key,))


def _check_dict_remove(meta: Any, parent_parts: Sequence[Any], key: Any) -> None:
    eff = _effective_meta(meta, parent_parts)
    required = eff.get("required")
    if isinstance(required, (list, tuple)) and any(
        str(k) == str(key) for k in required
    ):
        raise PatchError("键 %r 为 required，不能删除" % (key,))
    if not _dict_extensible(meta, parent_parts):
        raise PatchError("对象不可扩展，不能删除键：%r" % (key,))


def _check_list_modify(meta: Any, list_parts: Sequence[Any]) -> None:
    if not _list_extensible(meta, list_parts):
        raise PatchError("数组未声明 $__META_EXTENSIBLE__$，不能增删元素")


def _strict_set_enabled(meta: Any, strict_set: Optional[bool] = None) -> bool:
    if strict_set is not None:
        return bool(strict_set)
    paths = _meta_paths_of(meta)
    root = paths.get("") if isinstance(paths.get(""), dict) else {}
    if root.get("strictSet") is True:
        return True
    if isinstance(meta, dict) and meta.get("strictSet") is True:
        return True
    return False


# ---- InitVar YAML ----


def _fence_blocks(text: str) -> List[str]:
    """提取全部 code fence 内容；无 fence 时整段视为一块。

    卡内 [InitVar] 可能是单个 fenced YAML，也可能拆成多段 fence 叠加，
    需逐块解析后再深合并（拼成一段会出现重复键被后者覆盖）。
    """
    blocks = _FENCE_RE.findall(text or "")
    return blocks if blocks else [text or ""]


def _strip_fence(text: str) -> str:
    """提取并拼接全部 code fence 内容；无 fence 时原样返回。"""
    return "\n".join(_fence_blocks(text))


def _entry_title(entry: Any) -> str:
    if isinstance(entry, dict):
        return str(entry.get("title") or "")
    return str(getattr(entry, "title", "") or "")


def _entry_content(entry: Any) -> str:
    if isinstance(entry, dict):
        return str(entry.get("content") or "")
    return str(getattr(entry, "content", "") or "")


def deep_merge(base: Dict[str, Any], extra: Dict[str, Any]) -> Dict[str, Any]:
    """深合并两个字典：嵌套 dict 递归合并，其余类型由 later 覆盖。"""
    for key, value in (extra or {}).items():
        cur = base.get(key)
        if isinstance(cur, dict) and isinstance(value, dict):
            deep_merge(cur, value)
        else:
            base[key] = copy.deepcopy(value)
    return base


def _stat_root(parsed: Dict[str, Any]) -> Dict[str, Any]:
    """YAML 顶层可能直接是 stat_data，也可能包一层 ``stat_data:``。"""
    inner = parsed.get("stat_data")
    if isinstance(inner, dict):
        return inner
    return parsed


def _normalize_yaml_block(raw: str) -> str:
    """规范化内联 YAML 块：统一换行、去行尾空白、去首尾空行、整体去缩进。

    不能先 ``strip()``：内联块常以 ``\\r\\n  `` 开头，缩进会被整块削掉一行，
    而后续行仍保留原缩进，PyYAML 会把它当成非法缩进。
    """
    text = (raw or "").replace("\r\n", "\n").replace("\r", "\n")
    text = "\n".join(line.rstrip() for line in text.split("\n"))
    return textwrap.dedent(text.strip("\n"))


_INIT_MACRO_RE = re.compile(r"\{\{\s*(user|char|group)\s*\}\}", re.IGNORECASE)
_INIT_MACRO_KEY_RE = re.compile(r"^\{\{\s*(user|char|group)\s*\}\}$", re.IGNORECASE)


def _macro_value(kind: str, char_name: str, user_name: str,
                 group_names: Optional[Sequence[str]]) -> str:
    """与提示词侧 ``render_tavern_macros`` 同名的回退值，保证两边一致。"""
    if kind == "char":
        return char_name or "角色"
    if kind == "user":
        return user_name or "用户"
    return "、".join(group_names or [])


def _expand_init_macros(text: str, char_name: str = "", user_name: str = "",
                        group_names: Optional[Sequence[str]] = None) -> str:
    """展开 InitVar YAML 里的 ``{{user}}/{{char}}/{{group}}``。

    MVU 状态键必须与提示词里模型看到的键一致。提示词侧世界书渲染会把
    ``{{user}}`` 展开成用户名，而 InitVar 若不展开，本地 stat_data 会停在
    字面量 ``{{user}}`` 上；模型按提示词里的名字生成 patch 路径后，整块
    更新会因“路径不存在”被原子丢弃（面板数值因此不再变化）。
    """
    if not isinstance(text, str) or "{{" not in text:
        return text or ""

    def _repl(match: "re.Match[str]") -> str:
        return _macro_value(match.group(1).lower(), char_name, user_name,
                            group_names)

    return _INIT_MACRO_RE.sub(_repl, text)


def _absorb_init_parsed(parsed: Dict[str, Any], merged: Dict[str, Any],
                        meta_paths: Dict[str, Any]) -> None:
    """把一段解析好的 InitVar 合并进状态，同时剔除并记录 $meta 信息。"""
    raw_root_meta = parsed.get(_META_KEY)
    if isinstance(raw_root_meta, dict):
        _record_meta(meta_paths, [], raw_root_meta)
    root = _stat_root(parsed)
    cleaned = _strip_meta_tree(root, [], meta_paths)
    if isinstance(cleaned, dict):
        deep_merge(merged, cleaned)


def _merge_inline_init(text: str, merged: Dict[str, Any],
                       warnings: List[str],
                       meta_paths: Optional[Dict[str, Any]] = None) -> None:
    """把开场白内联 ``<InitVar>`` 块合并进 ``merged``（后者覆盖前者）。"""
    if not text or not _INLINE_INIT_RE.search(text):
        return
    if yaml is None:
        warnings.append("缺少 PyYAML，内联 <InitVar> 无法解析")
        return
    if meta_paths is None:
        meta_paths = {}
    for match in _INLINE_INIT_RE.finditer(text):
        for raw in _fence_blocks(match.group(1)):
            raw = _normalize_yaml_block(raw)
            if not raw:
                continue
            if len(raw) > MAX_INIT_YAML:
                warnings.append("<InitVar> 超过 %d 字节，已忽略" % MAX_INIT_YAML)
                continue
            try:
                parsed = yaml.safe_load(raw)
            except yaml.YAMLError as exc:  # type: ignore[union-attr]
                warnings.append("<InitVar> YAML 解析失败：%s" % exc)
                continue
            if not isinstance(parsed, dict):
                warnings.append("<InitVar> 顶层不是对象，已忽略")
                continue
            _absorb_init_parsed(parsed, merged, meta_paths)


def load_init_var_meta(table: Sequence[Any], first_mes: str = "", *,
                       char_name: str = "", user_name: str = "",
                       group_names: Optional[Sequence[str]] = None,
                       ) -> Tuple[Dict[str, Any], List[str], Dict[str, Any]]:
    """合并 InitVar 并返回 (stat_data, warnings, meta)。

    ``meta`` 形如 ``{"paths": {<编码路径>: $meta 内容}, "strictSet": bool}``，
    用于后续 ``_.assign`` / ``_.remove`` 的结构保护与 VWD 行为控制。
    """
    warnings: List[str] = []
    merged: Dict[str, Any] = {}
    meta_paths: Dict[str, Any] = {}
    for entry in table or []:
        if not _INITVAR_TITLE_RE.search(_entry_title(entry)):
            continue
        if yaml is None:
            warnings.append("缺少 PyYAML，[InitVar] 无法解析")
            return {}, warnings, _new_meta()
        for raw in _fence_blocks(_entry_content(entry)):
            raw = _expand_init_macros(
                raw, char_name=char_name, user_name=user_name,
                group_names=group_names,
            ).strip()
            if not raw:
                continue
            if len(raw) > MAX_INIT_YAML:
                warnings.append("[InitVar] 超过 %d 字节，已忽略" % MAX_INIT_YAML)
                continue
            try:
                parsed = yaml.safe_load(raw)
            except yaml.YAMLError as exc:  # type: ignore[union-attr]
                warnings.append("[InitVar] YAML 解析失败：%s" % exc)
                continue
            if not isinstance(parsed, dict):
                warnings.append("[InitVar] 顶层不是对象，已忽略")
                continue
            _absorb_init_parsed(parsed, merged, meta_paths)
    _merge_inline_init(
        _expand_init_macros(
            first_mes or "", char_name=char_name, user_name=user_name,
            group_names=group_names,
        ),
        merged, warnings, meta_paths,
    )
    root_meta = meta_paths.get("")
    strict_set = bool(isinstance(root_meta, dict) and root_meta.get("strictSet"))
    meta = {"paths": meta_paths, "strictSet": strict_set}
    return merged, warnings, meta


def load_init_var(table: Sequence[Any], first_mes: str = "", *,
                  char_name: str = "", user_name: str = "",
                  group_names: Optional[Sequence[str]] = None,
                  ) -> Tuple[Dict[str, Any], List[str]]:
    """合并 ``[InitVar]`` 世界书条目与开场白内联 ``<InitVar>``。返回 (stat_data, warnings)。

    合并顺序：先 table 条目，后开场白内联块——内联更贴近本局实际开场，覆盖前者。
    ``char_name``/``user_name`` 与提示词侧宏替换使用同一组名字；InitVar 里的
    ``{{user}}`` 等标记必须先展开再解析 YAML，否则状态键与模型写的 patch 路径
    不一致（见 ``_expand_init_macros``）。``$meta`` / ``$__META_EXTENSIBLE__$``
    会被剔除，不进入 stat_data。
    """
    merged, warnings, _meta = load_init_var_meta(
        table, first_mes, char_name=char_name, user_name=user_name,
        group_names=group_names,
    )
    return merged, warnings


def _script_texts(character: Any) -> List[str]:
    out: List[str] = []
    for raw in getattr(character, "regex_scripts", None) or []:
        if not isinstance(raw, dict):
            continue
        for key in ("findRegex", "replaceString", "scriptName"):
            val = raw.get(key)
            if isinstance(val, str):
                out.append(val)
    return out


def card_uses_mvu(character: Any) -> bool:
    """卡内是否声明了 MVU（InitVar/mvu_update 条目、内联 InitVar 或更新块脚本）。

    只用 ``<InitVar>`` 作为内联强信号：大量非 MVU 卡的教程文本会提到
    ``<UpdateVariable>``，单凭它判断误报率高。
    """
    for entry in getattr(character, "table", None) or []:
        if _MVU_DECL_TITLE_RE.search(_entry_title(entry)):
            return True
    if _INLINE_INIT_RE.search(getattr(character, "first_mes", "") or ""):
        return True
    for text in _script_texts(character):
        lowered = text.lower()
        if "updatevariable" in lowered or "jsonpatch" in lowered:
            return True
    return False


def selected_greeting(character: Any, index: Any) -> str:
    """按会话记录的 greeting_index 取开场白原文；越界/空回落到 first_mes。"""
    try:
        idx = int(index or 0)
    except (TypeError, ValueError):
        idx = 0
    if idx > 0:
        alts = list(getattr(character, "alternate_greetings", None) or [])
        if 0 <= idx - 1 < len(alts):
            text = str(alts[idx - 1] or "").strip()
            if text:
                return text
    return getattr(character, "first_mes", "") or ""


def _initialized_lorebooks(character: Any, first_mes: str = "") -> Dict[str, Any]:
    """记录已初始化变量的“世界书”。

    FlyAI 的 InitVar 来自角色卡 ``table`` 与开场白内联块，没有 SillyTavern
    那样的多本世界书；这里按上游约定记录一个书名为键的空数组，
    书名为角色绑定的世界书名（``extensions.world``），否则回落角色名。
    """
    ext = getattr(character, "extensions", None) or {}
    name = ""
    if isinstance(ext, dict):
        for key in ("world", "lorebook", "book"):
            val = ext.get(key)
            if isinstance(val, str) and val.strip():
                name = val.strip()
                break
    if not name:
        name = str(getattr(character, "name", "") or "").strip() or "unknown"
    if not card_uses_mvu(character):
        return {}
    return {name: []}


def build_initial_state(character: Any, *, user_name: str = "",
                        group_names: Optional[Sequence[str]] = None,
                        first_mes: Optional[str] = None,
                        ) -> Tuple[Dict[str, Any], List[str]]:
    """为角色卡构造会话级 MVU 初值。

    返回 (state, warnings)，state 形如
    ``{"enabled", "initialized", "char_id", "initial", "stat_data"}``。
    ``user_name`` 需与提示词侧一致：没有用户角色卡时传空串，由宏回退成
    ``"用户"``，与 ``render_tavern_macros`` 相同。``first_mes`` 用于覆盖
    角色卡默认开场白（会话选择了备用问候时，其内联 ``<InitVar>`` 也要生效）。
    """
    warnings: List[str] = []
    if not card_uses_mvu(character):
        return {"enabled": False}, warnings
    if first_mes is None:
        first_mes = getattr(character, "first_mes", "") or ""
    init_data, init_warnings, meta = load_init_var_meta(
        getattr(character, "table", None) or [],
        first_mes,
        char_name=getattr(character, "name", "") or "",
        user_name=user_name,
        group_names=group_names,
    )
    warnings.extend(init_warnings)
    return {
        "enabled": True,
        "initialized": True,
        "char_id": str(getattr(character, "id", "") or ""),
        "initial": copy.deepcopy(init_data),
        "stat_data": copy.deepcopy(init_data),
        "meta": meta,
        "display_data": {},
        "delta_data": {},
        "initialized_lorebooks": _initialized_lorebooks(character, first_mes),
    }, warnings


# ---- JSON Patch（RFC 6902）----


def _decode_token(token: str) -> str:
    return token.replace("~1", "/").replace("~0", "~")


def _parse_path(path: Any) -> List[str]:
    if not isinstance(path, str):
        raise PatchError("path 必须是字符串")
    path = path.strip()
    if not path:
        return []
    if path.startswith("/"):
        return [_decode_token(p) for p in path[1:].split("/")]
    # 容忍卡内/模型常用的点路径写法（stat_data.a.b）
    if "." in path and "/" not in path and "[" not in path:
        return [p for p in path.split(".") if p]
    raise PatchError("path 必须以 / 开头：%r" % path)


def normalize_path(path: Any) -> List[str]:
    """``/stat_data/x`` 与 ``/x`` 都落到 stat_data 根上。"""
    parts = _parse_path(path)
    if parts and parts[0] == "stat_data":
        parts = parts[1:]
    return parts


def _index(token: str, seq: List[Any], allow_end: bool) -> int:
    if token == "-":
        if allow_end:
            return len(seq)
        raise PatchError("数组下标不能为 '-'")
    if not token.isdigit():
        raise PatchError("数组下标非法：%r" % token)
    idx = int(token)
    limit = len(seq) if allow_end else len(seq) - 1
    if idx > limit:
        raise PatchError("数组下标越界：%d" % idx)
    return idx


def _parent(root: Any, parts: List[str]) -> Any:
    cur = root
    for part in parts:
        if isinstance(cur, dict):
            if part not in cur:
                raise PatchError("路径不存在：%r" % part)
            cur = cur[part]
        elif isinstance(cur, list):
            cur = cur[_index(part, cur, allow_end=False)]
        else:
            raise PatchError("路径穿过标量值")
    return cur


def _get(root: Any, parts: List[str]) -> Any:
    return _parent(root, parts) if parts else root


def _numeric(value: Any, name: str) -> Any:
    """把增量操作的操作数转成数字；容忍模型输出的数字字符串（"+5"、"3"）。

    bool 是 int 的子类，显式排除，避免 ``true`` 被当成 1 静默累加。
    """
    if isinstance(value, bool):
        raise PatchError("%s 不是数字：%r" % (name, value))
    if isinstance(value, (int, float)):
        return value
    text = str(value or "").strip()
    try:
        if re.fullmatch(r"[+-]?\d+", text):
            return int(text)
        return float(text)
    except ValueError:
        raise PatchError("%s 不是数字：%r" % (name, value))


def _apply_one(root: Any, op: Dict[str, Any]) -> Any:
    name = op.get("op")
    path = normalize_path(op.get("path"))
    if name == "add":
        if not path:
            return copy.deepcopy(op.get("value"))
        parent = _parent(root, path[:-1])
        key = path[-1]
        if isinstance(parent, dict):
            parent[key] = copy.deepcopy(op.get("value"))
        elif isinstance(parent, list):
            parent.insert(_index(key, parent, allow_end=True), copy.deepcopy(op.get("value")))
        else:
            raise PatchError("add 的父节点不是容器")
    elif name == "remove":
        if not path:
            raise PatchError("不能删除根节点")
        parent = _parent(root, path[:-1])
        key = path[-1]
        if isinstance(parent, dict):
            if key not in parent:
                raise PatchError("remove 的键不存在：%r" % key)
            del parent[key]
        elif isinstance(parent, list):
            del parent[_index(key, parent, allow_end=False)]
        else:
            raise PatchError("remove 的父节点不是容器")
    elif name == "replace":
        if not path:
            return copy.deepcopy(op.get("value"))
        parent = _parent(root, path[:-1])
        key = path[-1]
        if isinstance(parent, dict):
            if key not in parent:
                raise PatchError("replace 的键不存在：%r" % key)
            parent[key] = copy.deepcopy(op.get("value"))
        elif isinstance(parent, list):
            parent[_index(key, parent, allow_end=False)] = copy.deepcopy(op.get("value"))
        else:
            raise PatchError("replace 的父节点不是容器")
    elif name == "delta":
        # 卡内自定义扩展：在原数值上累加（RFC 6902 没有增量语义）。
        # 目标键不存在时从 0 起算——InitVar 定义的是全集，键缺失多半是模型
        # 新增的合法字段，整块丢弃反而会丢光同块内其它正确改动。
        if not path:
            raise PatchError("delta 的路径不能是根节点")
        parent = _parent(root, path[:-1])
        key = path[-1]
        step = _numeric(op.get("value"), "delta")
        if isinstance(parent, dict):
            parent[key] = _numeric(parent.get(key, 0), "delta 目标") + step
        elif isinstance(parent, list):
            idx = _index(key, parent, allow_end=False)
            parent[idx] = _numeric(parent[idx], "delta 目标") + step
        else:
            raise PatchError("delta 的父节点不是容器")
    elif name == "insert":
        # 卡内自定义扩展：dict 按 key 写入，list 按下标插入（"-" 追加）。
        if not path:
            raise PatchError("insert 的路径不能是根节点")
        parent = _parent(root, path[:-1])
        key = path[-1]
        if isinstance(parent, dict):
            parent[key] = copy.deepcopy(op.get("value"))
        elif isinstance(parent, list):
            parent.insert(_index(key, parent, allow_end=True), copy.deepcopy(op.get("value")))
        else:
            raise PatchError("insert 的父节点不是容器")
    elif name == "move":
        src = normalize_path(op.get("from"))
        if not src:
            raise PatchError("move 的 from 不能是根节点")
        if path[: len(src)] == src and len(path) > len(src):
            raise PatchError("move 不能移入自身的子路径")
        value = copy.deepcopy(_get(root, src))
        root = _apply_one(root, {"op": "remove", "path": op.get("from")})
        root = _apply_one(root, {"op": "add", "path": op.get("path"), "value": value})
    elif name == "copy":
        src = normalize_path(op.get("from"))
        value = copy.deepcopy(_get(root, src))
        root = _apply_one(root, {"op": "add", "path": op.get("path"), "value": value})
    elif name == "test":
        if _get(root, path) != op.get("value"):
            raise PatchError("test 失败：%r" % (op.get("path"),))
    else:
        raise PatchError("不支持的 op：%r" % (name,))
    return root


def apply_patch(document: Any, operations: Any) -> Dict[str, Any]:
    """在 stat_data 副本上原子应用一组 JSON Patch op，失败抛 PatchError。"""
    if not isinstance(operations, list):
        raise PatchError("JSONPatch 必须是数组")
    if not operations:
        return copy.deepcopy(document if isinstance(document, dict) else {})
    root: Any = copy.deepcopy(document if isinstance(document, dict) else {})
    for op in operations:
        if not isinstance(op, dict):
            raise PatchError("op 必须是对象")
        root = _apply_one(root, op)
    if not isinstance(root, dict):
        # MVU 根必须是对象；被整体替换成标量视为非法
        raise PatchError("更新后根节点不是对象")
    return root


# ---- MVU 更新命令（_.set / _.add / _.assign / _.remove）与 VWD ----

_MISSING = object()
_CMD_RE = re.compile(r"_\s*\.\s*(set|add|assign|insert|remove|unset|delete)\s*\(")
_JS_NUM_RE = re.compile(r"[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?")


def _is_vwd(value: Any) -> bool:
    """ValueWithDescription：长度为 2、第二项为字符串、第一项为标量的数组。"""
    return (
        isinstance(value, list)
        and len(value) == 2
        and isinstance(value[1], str)
        and not isinstance(value[0], (dict, list))
    )


def _skip_js_string(text: str, start: int) -> int:
    quote = text[start]
    i = start + 1
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            i += 2
            continue
        if ch == quote:
            return i + 1
        i += 1
    raise PatchError("字符串未闭合")


class _JSValueParser:
    """解析更新命令里的 JS/JSON 字面量（单双引号、对象、数组、数字）。"""

    def __init__(self, text: str):
        self.text = text
        self.i = 0
        self.n = len(text)

    def _skip(self) -> None:
        while self.i < self.n:
            ch = self.text[self.i]
            if ch.isspace():
                self.i += 1
                continue
            if self.text.startswith("//", self.i):
                nl = self.text.find("\n", self.i)
                self.i = self.n if nl < 0 else nl
                continue
            if self.text.startswith("/*", self.i):
                end = self.text.find("*/", self.i + 2)
                if end < 0:
                    raise PatchError("块注释未闭合")
                self.i = end + 2
                continue
            break

    def _string(self) -> str:
        quote = self.text[self.i]
        i = self.i + 1
        out: List[str] = []
        n = self.n
        while i < n:
            ch = self.text[i]
            if ch == quote:
                self.i = i + 1
                return "".join(out)
            if ch == "\\":
                i += 1
                if i >= n:
                    raise PatchError("字符串转义不完整")
                esc = self.text[i]
                mapping = {
                    "n": "\n", "r": "\r", "t": "\t", "b": "\b",
                    "f": "\f", "v": "\v", "0": "\0", "\\": "\\",
                    "'": "'", '"': '"', "`": "`", "/": "/",
                }
                if esc in mapping:
                    out.append(mapping[esc])
                    i += 1
                elif esc == "x" and i + 2 < n:
                    try:
                        out.append(chr(int(self.text[i + 1:i + 3], 16)))
                    except ValueError:
                        raise PatchError("非法 \\x 转义")
                    i += 3
                elif esc == "u":
                    if i + 1 < n and self.text[i + 1] == "{":
                        end = self.text.find("}", i + 2)
                        if end < 0:
                            raise PatchError("非法 \\u{} 转义")
                        try:
                            out.append(chr(int(self.text[i + 2:end], 16)))
                        except ValueError:
                            raise PatchError("非法 \\u{} 转义")
                        i = end + 1
                    elif i + 4 < n:
                        try:
                            out.append(chr(int(self.text[i + 1:i + 5], 16)))
                        except ValueError:
                            raise PatchError("非法 \\u 转义")
                        i += 5
                    else:
                        raise PatchError("非法 \\u 转义")
                elif esc == "\n":
                    i += 1
                else:
                    out.append(esc)
                    i += 1
                continue
            out.append(ch)
            i += 1
        raise PatchError("字符串未闭合")

    def _number(self) -> Any:
        m = _JS_NUM_RE.match(self.text, self.i)
        if not m:
            raise PatchError("非法数字")
        raw = m.group(0)
        self.i = m.end()
        if any(c in raw for c in ".eE"):
            return float(raw)
        return int(raw)

    def value(self) -> Any:
        self._skip()
        if self.i >= self.n:
            raise PatchError("缺少值")
        ch = self.text[self.i]
        if ch in "'\"`":
            return self._string()
        if ch == "{":
            return self._object()
        if ch == "[":
            return self._array()
        for word, val in (("true", True), ("false", False),
                          ("null", None), ("undefined", None)):
            if self.text.startswith(word, self.i):
                after = self.i + len(word)
                if after >= self.n or not (self.text[after].isalnum()
                                           or self.text[after] == "_"):
                    self.i = after
                    return val
        if ch.isdigit() or ch in "+-.":
            return self._number()
        raise PatchError("无法解析的字面量：%r" % self.text[self.i:self.i + 20])

    def _array(self) -> List[Any]:
        self.i += 1
        out: List[Any] = []
        while True:
            self._skip()
            if self.i >= self.n:
                raise PatchError("数组未闭合")
            if self.text[self.i] == "]":
                self.i += 1
                return out
            out.append(self.value())
            self._skip()
            if self.i < self.n and self.text[self.i] == ",":
                self.i += 1
                continue
            if self.i < self.n and self.text[self.i] == "]":
                self.i += 1
                return out
            raise PatchError("数组缺少逗号或右括号")

    def _object(self) -> Dict[str, Any]:
        self.i += 1
        out: Dict[str, Any] = {}
        while True:
            self._skip()
            if self.i >= self.n:
                raise PatchError("对象未闭合")
            if self.text[self.i] == "}":
                self.i += 1
                return out
            ch = self.text[self.i]
            if ch in "'\"`":
                key = self._string()
            else:
                start = self.i
                while self.i < self.n and (
                    self.text[self.i].isalnum()
                    or self.text[self.i] in "_$"
                    or ord(self.text[self.i]) > 127
                ):
                    self.i += 1
                key = self.text[start:self.i]
                if not key:
                    raise PatchError("对象键非法")
            self._skip()
            if self.i >= self.n or self.text[self.i] != ":":
                raise PatchError("对象键后缺少冒号")
            self.i += 1
            out[str(key)] = self.value()
            self._skip()
            if self.i < self.n and self.text[self.i] == ",":
                self.i += 1
                continue
            if self.i < self.n and self.text[self.i] == "}":
                self.i += 1
                return out
            raise PatchError("对象缺少逗号或右括号")

    def finish(self) -> None:
        self._skip()
        if self.i < self.n:
            raise PatchError("字面量后有多余内容：%r" % self.text[self.i:self.i + 20])


def _find_matching_paren(text: str, open_idx: int) -> int:
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _skip_js_string(text, i)
            continue
        if text.startswith("//", i):
            nl = text.find("\n", i)
            i = n if nl < 0 else nl
            continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end < 0:
                raise PatchError("注释未闭合")
            i = end + 2
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise PatchError("命令括号未闭合")


def _parse_arg_list(inner: str) -> List[Any]:
    parser = _JSValueParser(inner)
    args: List[Any] = []
    while True:
        parser._skip()
        if parser.i >= parser.n:
            break
        if parser.text[parser.i] == ",":
            parser.i += 1
            continue
        args.append(parser.value())
        parser._skip()
        if parser.i >= parser.n:
            break
        if parser.text[parser.i] == ",":
            parser.i += 1
            continue
        raise PatchError("参数列表缺少逗号：%r" % inner[parser.i:parser.i + 20])
    return args


def _parse_mvu_path(path: Any) -> Tuple[List[Any], bool]:
    """解析命令路径，返回 (路径段列表, 末段是否显式数组下标)。

    支持 ``stat_data.a.b``、``stat_data.物品[0]``、``a["x"]`` 与 JSON Pointer。
    """
    if not isinstance(path, str):
        raise PatchError("path 必须是字符串")
    s = path.strip()
    if not s:
        return [], False
    if s.startswith("/"):
        parts: List[Any] = [_decode_token(p) for p in s[1:].split("/")]
        if parts and str(parts[0]) == "stat_data":
            parts = parts[1:]
        return parts, False
    parts = []
    i = 0
    n = len(s)
    last_explicit = False
    while i < n:
        ch = s[i]
        if ch == ".":
            i += 1
            continue
        if ch == "[":
            j = i + 1
            quote = ""
            escaped = False
            while j < n:
                c = s[j]
                if escaped:
                    escaped = False
                elif c == "\\":
                    escaped = True
                elif quote:
                    if c == quote:
                        quote = ""
                elif c in "'\"":
                    quote = c
                elif c == "]":
                    break
                j += 1
            if j >= n:
                raise PatchError("path 下标未闭合：%r" % path)
            inner = s[i + 1:j].strip()
            if not inner:
                raise PatchError("path 下标为空：%r" % path)
            if inner[0] in "'\"":
                parser = _JSValueParser(inner)
                key = parser.value()
                parser.finish()
                parts.append(str(key))
                last_explicit = False
            else:
                if re.fullmatch(r"-?\d+", inner):
                    parts.append(int(inner))
                    last_explicit = True
                else:
                    parts.append(inner)
                    last_explicit = False
            i = j + 1
            continue
        j = i
        while j < n and s[j] not in ".[":
            j += 1
        key = s[i:j].strip()
        if not key:
            raise PatchError("path 非法：%r" % path)
        if key == "stat_data" and not parts:
            i = j
            continue
        parts.append(key)
        last_explicit = False
        i = j
    return parts, last_explicit


def _scan_mvu_commands(text: str) -> List[Dict[str, Any]]:
    """从更新块文本里按出现顺序抽取 ``_.set/_.add/_.assign/_.remove`` 命令。"""
    out: List[Dict[str, Any]] = []
    i = 0
    n = len(text or "")
    while i < n:
        ch = text[i]
        if ch in "'\"`":
            i = _skip_js_string(text, i)
            continue
        if text.startswith("//", i):
            nl = text.find("\n", i)
            i = n if nl < 0 else nl
            continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            if end < 0:
                raise PatchError("块注释未闭合")
            i = end + 2
            continue
        if ch == "_":
            match = _CMD_RE.match(text, i)
            if match:
                open_idx = match.end() - 1
                close_idx = _find_matching_paren(text, open_idx)
                inner = text[open_idx + 1:close_idx]
                args = _parse_arg_list(inner)
                if not args or not isinstance(args[0], str):
                    raise PatchError("命令第一个参数必须是路径字符串")
                cmd = match.group(1)
                if cmd == "insert":
                    cmd = "assign"
                elif cmd in ("unset", "delete"):
                    cmd = "remove"
                raw_path = args[0]
                parts, _explicit = _parse_mvu_path(raw_path)
                if not parts:
                    raise PatchError("命令路径不能是根节点")
                op: Dict[str, Any] = {
                    "op": "mvu_" + cmd,
                    "path": raw_path,
                }
                if cmd == "set":
                    if len(args) == 2:
                        op["value"] = args[1]
                    elif len(args) == 3:
                        op["old"] = args[1]
                        op["value"] = args[2]
                        op["compare"] = True
                    else:
                        raise PatchError("_.set 参数个数应为 2 或 3")
                elif cmd == "add":
                    if len(args) != 2:
                        raise PatchError("_.add 参数个数应为 2")
                    op["value"] = args[1]
                elif cmd == "assign":
                    if len(args) == 2:
                        op["value"] = args[1]
                    elif len(args) == 3:
                        op["key"] = args[1]
                        op["value"] = args[2]
                    else:
                        raise PatchError("_.assign 参数个数应为 2 或 3")
                elif cmd == "remove":
                    if len(args) == 1:
                        pass
                    elif len(args) == 2:
                        op["target"] = args[1]
                    else:
                        raise PatchError("_.remove 参数个数应为 1 或 2")
                # 尾部 // 原因 或 /* 原因 */
                j = close_idx + 1
                while j < n and text[j] in " \t;":
                    j += 1
                reason = ""
                if text.startswith("//", j):
                    nl = text.find("\n", j)
                    end = n if nl < 0 else nl
                    reason = text[j + 2:end].strip()
                    j = end
                elif text.startswith("/*", j):
                    end = text.find("*/", j + 2)
                    if end < 0:
                        raise PatchError("注释未闭合")
                    reason = text[j + 2:end].strip()
                    j = end + 2
                if reason:
                    op["reason"] = reason
                out.append(op)
                i = j
                continue
        i += 1
    return out


def _seg_index(seg: Any, seq: List[Any], allow_end: bool) -> int:
    if isinstance(seg, bool):
        raise PatchError("数组下标非法：%r" % (seg,))
    if seg == "-":
        if allow_end:
            return len(seq)
        raise PatchError("数组下标不能为 '-'")
    if isinstance(seg, int):
        idx = seg
    else:
        text = str(seg)
        if not re.fullmatch(r"-?\d+", text):
            raise PatchError("数组下标非法：%r" % (seg,))
        idx = int(text)
    if idx < 0:
        raise PatchError("数组下标非法：%d" % idx)
    limit = len(seq) if allow_end else len(seq) - 1
    if idx > limit:
        raise PatchError("数组下标越界：%d" % idx)
    return idx


def _path_get(root: Any, parts: Sequence[Any]) -> Any:
    cur = root
    for seg in parts:
        if isinstance(cur, dict):
            key = str(seg)
            if key not in cur:
                raise PatchError("路径不存在：%r" % key)
            cur = cur[key]
        elif isinstance(cur, list):
            cur = cur[_seg_index(seg, cur, allow_end=False)]
        else:
            raise PatchError("路径穿过标量值")
    return cur


def _safe_get(root: Any, parts: Sequence[Any]) -> Any:
    try:
        return _path_get(root, parts)
    except PatchError:
        return _MISSING


def _resolve_parent(root: Any, parts: Sequence[Any],
                    create: bool = False) -> Any:
    cur = root
    for idx, seg in enumerate(parts[:-1]):
        nxt = parts[idx + 1]
        if isinstance(cur, dict):
            key = str(seg)
            if key not in cur:
                if not create:
                    raise PatchError("路径不存在：%r" % key)
                cur[key] = [] if isinstance(nxt, int) else {}
            cur = cur[key]
        elif isinstance(cur, list):
            cur = cur[_seg_index(seg, cur, allow_end=False)]
        else:
            raise PatchError("路径穿过标量值")
    return cur


def _add_value(cur: Any, delta: Any) -> Any:
    if isinstance(cur, bool) or isinstance(delta, bool):
        raise PatchError("add 的目标与增量不能是布尔值")
    if isinstance(cur, (int, float)):
        if isinstance(delta, (int, float)):
            return cur + delta
        return cur + _numeric(delta, "add")
    if isinstance(cur, str) and isinstance(delta, str):
        return cur + delta
    if isinstance(cur, list):
        out = copy.deepcopy(cur)
        if isinstance(delta, list):
            out.extend(copy.deepcopy(delta))
        else:
            out.append(copy.deepcopy(delta))
        return out
    if isinstance(cur, dict) and isinstance(delta, dict):
        out = copy.deepcopy(cur)
        deep_merge(out, copy.deepcopy(delta))
        return out
    if cur is None:
        return copy.deepcopy(delta)
    raise PatchError("add 目标不是可增量类型：%r" % (cur,))


def _template_for(meta: Any, parts: Sequence[Any]) -> Any:
    entry = _meta_paths_of(meta).get(_meta_key(parts))
    if isinstance(entry, dict) and "template" in entry:
        return copy.deepcopy(entry.get("template"))
    return None


def _template_flags(meta: Any) -> Tuple[bool, bool]:
    paths = _meta_paths_of(meta)
    root = paths.get("") if isinstance(paths.get(""), dict) else {}
    strict = bool(root.get("strictTemplate") or (
        isinstance(meta, dict) and meta.get("strictTemplate")))
    concat = True
    if "concatTemplateArray" in root:
        concat = bool(root.get("concatTemplateArray"))
    elif isinstance(meta, dict) and "concatTemplateArray" in meta:
        concat = bool(meta.get("concatTemplateArray"))
    return strict, concat


def _apply_template(value: Any, template: Any, strict: bool,
                    concat: bool) -> Any:
    """上游 applyTemplate：值优先于模板合并；类型不匹配时原样返回。"""
    if template is None:
        return value
    value_is_object = isinstance(value, dict)
    value_is_array = isinstance(value, list)
    template_is_array = isinstance(template, list)
    if value_is_object and not template_is_array:
        if not isinstance(template, dict):
            return value
        out = copy.deepcopy(template)
        deep_merge(out, copy.deepcopy(value))
        return out
    if value_is_array and template_is_array:
        if concat:
            return copy.deepcopy(value) + copy.deepcopy(template)
        merged = copy.deepcopy(template)
        for i, item in enumerate(value):
            if i < len(merged) and isinstance(merged[i], dict) and isinstance(item, dict):
                deep_merge(merged[i], copy.deepcopy(item))
            elif i < len(merged):
                merged[i] = copy.deepcopy(item)
            else:
                merged.append(copy.deepcopy(item))
        return merged
    if ((value_is_object or value_is_array)
            and template_is_array != value_is_array):
        return value
    if (not value_is_object and not value_is_array
            and isinstance(template, (dict, list))):
        return value
    if (not value_is_object and not value_is_array and template_is_array):
        if strict:
            return value
        if concat:
            return [copy.deepcopy(value)] + copy.deepcopy(template)
        merged = copy.deepcopy(template)
        if merged and isinstance(merged[0], dict) and isinstance(value, dict):
            deep_merge(merged[0], copy.deepcopy(value))
        elif merged:
            merged[0] = copy.deepcopy(value)
        else:
            merged = [copy.deepcopy(value)]
        return merged
    return value


def _apply_mvu_op(root: Dict[str, Any], op: Dict[str, Any],
                  meta: Any, strict_set: bool) -> Dict[str, Any]:
    name = op.get("op")
    parts, explicit_index = _parse_mvu_path(op.get("path"))
    if not parts:
        raise PatchError("命令路径不能是根节点")

    if name == "mvu_set":
        compare = bool(op.get("compare"))
        old_expected = op.get("old", _MISSING)
        value = op.get("value")
        parent = _resolve_parent(root, parts, create=True)
        last = parts[-1]
        if isinstance(parent, dict):
            key = str(last)
            exists = key in parent
            if (not explicit_index and not strict_set and exists
                    and _is_vwd(parent[key])):
                if compare and parent[key][0] != old_expected:
                    return root
                parent[key][0] = copy.deepcopy(value)
            else:
                if compare:
                    if not exists or parent[key] != old_expected:
                        return root
                parent[key] = copy.deepcopy(value)
        elif isinstance(parent, list):
            idx = _seg_index(last, parent, allow_end=False)
            if compare and parent[idx] != old_expected:
                return root
            parent[idx] = copy.deepcopy(value)
        else:
            raise PatchError("set 的父节点不是容器")

    elif name == "mvu_add":
        value = op.get("value")
        parent = _resolve_parent(root, parts, create=True)
        last = parts[-1]
        if isinstance(parent, dict):
            key = str(last)
            if (not explicit_index and not strict_set
                    and key in parent and _is_vwd(parent[key])):
                parent[key][0] = _add_value(parent[key][0], value)
            elif key in parent:
                parent[key] = _add_value(parent[key], value)
            else:
                parent[key] = copy.deepcopy(value)
        elif isinstance(parent, list):
            idx = _seg_index(last, parent, allow_end=False)
            parent[idx] = _add_value(parent[idx], value)
        else:
            raise PatchError("add 的父节点不是容器")

    elif name == "mvu_assign":
        try:
            value = op.get("value")
            _strict_tpl, _concat_tpl = _template_flags(meta)
            _tpl = _template_for(meta, parts)
            if "key" in op:
                key_arg = op["key"]
                target = _safe_get(root, parts)
                if target is _MISSING:
                    parent = _resolve_parent(root, parts, create=True)
                    last = parts[-1]
                    if isinstance(parent, dict):
                        _check_dict_add(meta, parts[:-1], last)
                        parent[str(last)] = {}
                        target = parent[str(last)]
                    elif isinstance(parent, list):
                        idx = _seg_index(last, parent, allow_end=False)
                        parent[idx] = {}
                        target = parent[idx]
                    else:
                        raise PatchError("assign 的父节点不是容器")
                if isinstance(target, dict):
                    key = str(key_arg)
                    if key not in target:
                        _check_dict_add(meta, parts, key)
                    target[key] = _apply_template(
                        copy.deepcopy(value), _tpl, _strict_tpl, _concat_tpl)
                elif isinstance(target, list):
                    if key_arg == "-":
                        _check_list_modify(meta, parts)
                        target.append(_apply_template(
                            copy.deepcopy(value), _tpl, _strict_tpl, _concat_tpl))
                    else:
                        idx = _seg_index(key_arg, target, allow_end=True)
                        if idx == len(target):
                            _check_list_modify(meta, parts)
                            target.append(_apply_template(
                                copy.deepcopy(value), _tpl, _strict_tpl, _concat_tpl))
                        else:
                            target[idx] = _apply_template(
                                copy.deepcopy(value), _tpl, _strict_tpl, _concat_tpl)
                else:
                    raise PatchError("assign 目标不是容器")
            else:
                cur = _safe_get(root, parts)
                if cur is _MISSING:
                    parent = _resolve_parent(root, parts, create=True)
                    last = parts[-1]
                    if isinstance(parent, dict):
                        _check_dict_add(meta, parts[:-1], last)
                        parent[str(last)] = copy.deepcopy(value)
                    elif isinstance(parent, list):
                        idx = _seg_index(last, parent, allow_end=False)
                        parent[idx] = copy.deepcopy(value)
                    else:
                        raise PatchError("assign 的父节点不是容器")
                elif isinstance(cur, dict):
                    if not isinstance(value, dict):
                        raise PatchError("assign 合并值必须是对象")
                    for key, val in value.items():
                        if key not in cur:
                            _check_dict_add(meta, parts, key)
                        cur[key] = copy.deepcopy(val)
                elif isinstance(cur, list):
                    _check_list_modify(meta, parts)
                    cur.append(_apply_template(
                        copy.deepcopy(value), _tpl, _strict_tpl, _concat_tpl))
                else:
                    raise PatchError("assign 目标不是容器")

        except PatchError as exc:
            raise _SkipOp(str(exc))
    elif name == "mvu_remove":
        try:
            if "target" not in op:
                parent = _resolve_parent(root, parts, create=False)
                last = parts[-1]
                if isinstance(parent, dict):
                    key = str(last)
                    if key not in parent:
                        raise PatchError("remove 的键不存在：%r" % key)
                    _check_dict_remove(meta, parts[:-1], key)
                    del parent[key]
                elif isinstance(parent, list):
                    _check_list_modify(meta, parts)
                    idx = _seg_index(last, parent, allow_end=False)
                    del parent[idx]
                else:
                    raise PatchError("remove 的父节点不是容器")
            else:
                target = _path_get(root, parts)
                arg = op.get("target")
                if isinstance(target, dict):
                    key = str(arg)
                    if key not in target:
                        raise PatchError("remove 的键不存在：%r" % key)
                    _check_dict_remove(meta, parts, key)
                    del target[key]
                elif isinstance(target, list):
                    if isinstance(arg, int) and not isinstance(arg, bool):
                        _check_list_modify(meta, parts)
                        idx = _seg_index(arg, target, allow_end=False)
                        del target[idx]
                    else:
                        _check_list_modify(meta, parts)
                        matches = [i for i, item in enumerate(target) if item == arg]
                        if not matches:
                            raise PatchError("remove 未找到元素：%r" % (arg,))
                        for i in reversed(matches):
                            del target[i]
                else:
                    raise PatchError("remove 的路径不是容器")
        except PatchError as exc:
            raise _SkipOp(str(exc))
    else:
        raise PatchError("不支持的 MVU 命令：%r" % (name,))
    return root


def _apply_ops_block(root: Dict[str, Any], ops: Sequence[Any],
                     meta: Any = None, strict_set: bool = False,
                     warnings: Optional[List[str]] = None) -> Dict[str, Any]:
    for op in ops:
        if not isinstance(op, dict):
            raise PatchError("op 必须是对象")
        name = op.get("op")
        try:
            if isinstance(name, str) and name.startswith("mvu_"):
                root = _apply_mvu_op(root, op, meta, strict_set)
            else:
                root = _apply_one(root, op)
        except _SkipOp as exc:
            if warnings is not None:
                warnings.append("命令已跳过：%s" % exc)
    if not isinstance(root, dict):
        raise PatchError("更新后根节点不是对象")
    return root


def _diff_flat(old: Any, new: Any, parts: List[Any],
               out: List[Tuple[List[Any], Any, Any]]) -> None:
    if isinstance(old, dict) and isinstance(new, dict):
        keys = list(old.keys()) + [k for k in new.keys() if k not in old]
        for key in keys:
            if key not in old:
                out.append((parts + [str(key)], _MISSING, new[key]))
            elif key not in new:
                out.append((parts + [str(key)], old[key], _MISSING))
            else:
                _diff_flat(old[key], new[key], parts + [str(key)], out)
    elif old != new:
        out.append((parts, old, new))


def _fmt_display(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        return str(value)
    try:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return str(value)


def _reason_for(reasons: Optional[Dict[str, str]],
                path: str) -> str:
    if not reasons:
        return ""
    if path in reasons:
        return reasons[path]
    # 列表整体变化与下标命令原因对齐：物品 <-> 物品[0]
    best = ""
    for key, reason in reasons.items():
        if not reason:
            continue
        if path.startswith(key + "[") or key.startswith(path + "["):
            if len(key) > len(best):
                best = key
    if best:
        return reasons[best]
    if path.startswith(".") or path == "":
        return ""
    suffix = "." + path
    for key, reason in reasons.items():
        if reason and key.endswith(suffix):
            return reason
    return ""


def _display_tree(delta: Dict[str, Any],
                  stat_data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """生成上游形态的嵌套 display_data。

    ``display_data`` 是 ``stat_data`` 的完整嵌套克隆，本轮变更的叶子替换成
    ``旧->新 (原因)`` 字符串。deleted 路径在克隆后补写，保持可读。
    """
    tree: Dict[str, Any] = (
        copy.deepcopy(stat_data) if isinstance(stat_data, dict) else {}
    )
    for path, item in (delta or {}).items():
        if not isinstance(item, dict):
            continue
        parts = _parse_display_path(path)
        if not parts:
            continue
        reason = str(item.get("reason") or "").strip()
        _set_nested_path(tree, parts,
                         _display_text(item.get("old"), item.get("new"), reason))
    return tree


def _delta_tree(delta: Dict[str, Any]) -> Dict[str, Any]:
    """把结构化 delta 转成上游形态的嵌套字符串树（仅变更路径）。"""
    tree: Dict[str, Any] = {}
    for path, item in (delta or {}).items():
        if not isinstance(item, dict):
            continue
        parts = _parse_display_path(path)
        if not parts:
            continue
        reason = str(item.get("reason") or "").strip()
        _set_nested_path(tree, parts,
                         _display_text(item.get("old"), item.get("new"), reason))
    return tree


def display_from_delta(delta: Dict[str, Any],
                       stat_data: Optional[Dict[str, Any]] = None,
                       ) -> Dict[str, Any]:
    """结构化 delta → 嵌套 display_data（兼容旧调用名）。"""
    return _display_tree(delta, stat_data)


def merge_delta_data(base: Optional[Dict[str, Any]],
                     extra: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """把多轮回/多条消息的 delta_data 合并：同路径保留最初旧值、最新新值。"""
    merged: Dict[str, Any] = copy.deepcopy(base) if isinstance(base, dict) else {}
    for path, item in (extra or {}).items():
        if not isinstance(item, dict):
            continue
        if path in merged and isinstance(merged[path], dict):
            prev = merged[path]
            merged[path] = {
                "old": prev.get("old"),
                "new": item.get("new"),
                "reason": item.get("reason") or prev.get("reason") or "",
            }
        else:
            merged[path] = {
                "old": item.get("old"),
                "new": item.get("new"),
                "reason": item.get("reason") or "",
            }
    return merged


def build_delta_struct(before: Dict[str, Any], after: Dict[str, Any],
                       reasons: Optional[Dict[str, str]] = None,
                       ) -> Dict[str, Any]:
    """比对前后状态生成内部结构化扁平 delta（合并/调试/updates 用）。"""
    changes: List[Tuple[List[Any], Any, Any]] = []
    _diff_flat(before if isinstance(before, dict) else {},
               after if isinstance(after, dict) else {}, [], changes)
    delta: Dict[str, Any] = {}
    for parts, old, new in changes:
        path = _display_path(parts)
        if not path:
            continue
        old_val = None if old is _MISSING else copy.deepcopy(old)
        new_val = None if new is _MISSING else copy.deepcopy(new)
        reason = _reason_for(reasons, path)
        # VWD（[值, 说明]）只显示值的变化，说明不变
        if (_is_vwd_value(old_val) and _is_vwd_value(new_val)
                and old_val[1] == new_val[1]):
            old_val, new_val = old_val[0], new_val[0]
        delta[path] = {"old": old_val, "new": new_val, "reason": reason}
    return delta


def build_delta_data(before: Dict[str, Any], after: Dict[str, Any],
                     reasons: Optional[Dict[str, str]] = None,
                     ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """比对前后状态生成上游形态的 (delta_data 嵌套树, display_data 嵌套树)。"""
    delta = build_delta_struct(before, after, reasons)
    return _delta_tree(delta), _display_tree(delta, after)


def _command_record(op: Dict[str, Any]) -> Dict[str, Any]:
    """把内部 op 转成上游 COMMAND_PARSED 事件的命令记录。"""
    name = str(op.get("op") or "")
    typ = {"mvu_set": "set", "mvu_add": "add", "mvu_assign": "insert",
           "mvu_remove": "delete"}.get(name, name)
    path = str(op.get("path") or "")
    args: List[Any] = [path]
    if typ in ("insert", "assign"):
        if "key" in op:
            args.append(op.get("key"))
        args.append(op.get("value"))
    elif typ in ("delete", "remove"):
        if "target" in op:
            args.append(op.get("target"))
    elif typ in ("set", "add"):
        args.append(op.get("value"))
    else:
        if "value" in op:
            args.append(op.get("value"))
    return {
        "type": typ,
        "full_match": json.dumps(op, ensure_ascii=False, separators=(",", ":"), default=str),
        "args": args,
        "reason": str(op.get("reason") or "").strip(),
    }


def parse_message_updates(
    text: Optional[str],
    old_data: Optional[Dict[str, Any]],
    *,
    meta: Any = None,
    strict_set: Optional[bool] = None,
) -> Dict[str, Any]:
    """纯函数：解析并应用消息里的全部 MVU 更新，返回结构化结果。

    返回 dict：
    - ``stat_data``: 应用后的新状态；
    - ``applied``: 成功应用的更新块数；
    - ``warnings``: 告警列表；
    - ``delta_data`` / ``display_data``: 本轮变化（同路径合并）；
    - ``updates``: 每条命令/op 的 ``{op, path, old, new, reason}`` 记录。
    """
    blocks, warnings = extract_update_blocks(text)
    current = copy.deepcopy(old_data if isinstance(old_data, dict) else {})
    strict = _strict_set_enabled(meta, strict_set)
    applied = 0
    total_delta: Dict[str, Any] = {}
    updates: List[Dict[str, Any]] = []
    commands: List[Dict[str, Any]] = []

    for idx, ops in enumerate(blocks):
        if ops is None:
            continue
        reasons: Dict[str, str] = {}
        for op in ops:
            if not isinstance(op, dict):
                continue
            reason = str(op.get("reason") or "").strip()
            if not reason:
                continue
            try:
                parts, _ = _parse_mvu_path(op.get("path"))
                reasons[_display_path(parts)] = reason
            except PatchError:
                pass
        before = copy.deepcopy(current)
        working = copy.deepcopy(current)
        try:
            current = _apply_ops_block(working, ops, meta=meta,
                                       strict_set=strict, warnings=warnings)
        except PatchError as exc:
            warnings.append("更新块 #%d 应用失败，已整块丢弃：%s" % (idx + 1, exc))
            continue
        applied += 1
        delta = build_delta_struct(before, current, reasons)
        total_delta = merge_delta_data(total_delta, delta)
        for op in ops:
            if not isinstance(op, dict):
                continue
            commands.append(_command_record(op))
            try:
                parts, _ = _parse_mvu_path(op.get("path"))
                path = _display_path(parts)
            except PatchError:
                path = str(op.get("path") or "")
            old_val = _safe_get(before, parts) if path else _MISSING
            new_val = _safe_get(current, parts) if path else _MISSING
            updates.append({
                "op": str(op.get("op") or ""),
                "path": path,
                "old": None if old_val is _MISSING else copy.deepcopy(old_val),
                "new": None if new_val is _MISSING else copy.deepcopy(new_val),
                "reason": str(op.get("reason") or "").strip(),
            })

    return {
        "stat_data": current,
        "applied": applied,
        "warnings": warnings,
        "delta_data": _delta_tree(total_delta),
        "display_data": _display_tree(total_delta, current),
        "delta_struct": total_delta,
        "commands": commands,
        "updates": updates,
    }


# ---- <UpdateVariable> 解析与应用 ----


def extract_patches(text: Optional[str]) -> Tuple[List[List[Any]], List[str]]:
    """提取消息里的更新块，返回 (patch 数组列表, warnings)。"""
    if not text:
        return [], []
    warnings: List[str] = []
    blocks = list(_UPDATE_RE.finditer(text))
    if len(blocks) > MAX_UPDATE_BLOCKS:
        warnings.append("更新块超过 %d 个，其余已忽略" % MAX_UPDATE_BLOCKS)
        blocks = blocks[:MAX_UPDATE_BLOCKS]
    out: List[List[Any]] = []
    for idx, match in enumerate(blocks):
        body = match.group(1)
        if len(body) > MAX_UPDATE_BLOCK:
            warnings.append("更新块 #%d 过大，已忽略" % (idx + 1))
            continue
        inner = _PATCH_TAG_RE.search(body)
        raw = (inner.group(1) if inner else body).strip()
        raw = _strip_fence(raw).strip()
        if not raw:
            continue
        try:
            parsed = json.loads(raw)
        except (ValueError, json.JSONDecodeError):
            try:
                parsed = lenient_json_loads(raw)
            except Exception:
                warnings.append("更新块 #%d 不是合法 JSON，已忽略" % (idx + 1))
                continue
        if not isinstance(parsed, list):
            warnings.append("更新块 #%d 不是 JSON Patch 数组，已忽略" % (idx + 1))
            continue
        out.append(parsed)
    return out, warnings


def _mask_spans(text: str, spans: Sequence[Tuple[int, int]]) -> str:
    chars = list(text)
    for start, end in spans:
        for i in range(max(0, start), min(len(chars), end)):
            if chars[i] not in "\n\r":
                chars[i] = " "
    return "".join(chars)


_FENCE_MARK_RE = re.compile(r"(?m)^[ \t]*```[^\n]*$")


def _mask_fence_markers(text: str) -> str:
    return _FENCE_MARK_RE.sub(lambda m: " " * len(m.group(0)), text)


def _parse_update_block(body: str) -> Optional[List[Dict[str, Any]]]:
    spans = list(_PATCH_TAG_RE.finditer(body))
    if spans:
        ops: List[Any] = []
        for match in spans:
            raw = _strip_fence(match.group(1)).strip()
            if not raw:
                continue
            try:
                parsed = json.loads(raw)
            except (ValueError, json.JSONDecodeError):
                try:
                    parsed = lenient_json_loads(raw)
                except Exception:
                    raise PatchError("JSONPatch 不是合法 JSON")
            if not isinstance(parsed, list):
                raise PatchError("JSONPatch 不是数组")
            ops.extend(copy.deepcopy(parsed))
        masked = _mask_fence_markers(
            _mask_spans(body, [(m.start(), m.end()) for m in spans])
        )
        ops.extend(_scan_mvu_commands(masked))
        return ops or None
    stripped = _strip_fence(body).strip()
    if not stripped:
        return None
    if stripped.startswith("[") or stripped.startswith("{"):
        parsed: Any = None
        parsed_ok = False
        try:
            parsed = json.loads(stripped)
            parsed_ok = True
        except (ValueError, json.JSONDecodeError):
            try:
                parsed = lenient_json_loads(stripped)
                parsed_ok = True
            except Exception:
                parsed_ok = False
        if parsed_ok and parsed is not None:
            if not isinstance(parsed, list):
                raise PatchError("不是 JSON Patch 数组")
            return parsed
    cmds = _scan_mvu_commands(stripped)
    if cmds:
        return cmds
    raise PatchError("不是合法 JSON 或 MVU 更新命令")


def extract_update_blocks(
    text: Optional[str],
) -> Tuple[List[Optional[List[Dict[str, Any]]]], List[str]]:
    """提取全部 ``<UpdateVariable>`` 块，支持 JSONPatch 与 ``_.set`` 系列命令。

    返回 (blocks, warnings)；blocks 中每项是该块的 op 列表，``None`` 表示
    空块/解析失败的块（warnings 已记录原因）。
    """
    if not text:
        return [], []
    warnings: List[str] = []
    blocks = list(_UPDATE_RE.finditer(text))
    if len(blocks) > MAX_UPDATE_BLOCKS:
        warnings.append("更新块超过 %d 个，其余已忽略" % MAX_UPDATE_BLOCKS)
        blocks = blocks[:MAX_UPDATE_BLOCKS]
    out: List[Optional[List[Dict[str, Any]]]] = []
    for idx, match in enumerate(blocks):
        body = match.group(1)
        if len(body) > MAX_UPDATE_BLOCK:
            warnings.append("更新块 #%d 过大，已忽略" % (idx + 1))
            out.append(None)
            continue
        try:
            ops = _parse_update_block(body)
        except PatchError as exc:
            warnings.append("更新块 #%d 解析失败，已忽略：%s" % (idx + 1, exc))
            out.append(None)
            continue
        out.append(ops)
    return out, warnings


def apply_updates(
    stat_data: Optional[Dict[str, Any]],
    text: Optional[str],
    *,
    meta: Any = None,
    strict_set: Optional[bool] = None,
) -> Tuple[Dict[str, Any], int, List[str]]:
    """逐块应用更新；每块独立原子。返回 (新状态, 成功块数, warnings)。"""
    report = parse_message_updates(
        text, stat_data, meta=meta, strict_set=strict_set,
    )
    return report["stat_data"], report["applied"], report["warnings"]


def apply_to_state(state: Dict[str, Any], text: Optional[str]) -> Dict[str, Any]:
    """对会话 mvu 状态应用一条消息的更新并回写 stat/display/delta 字段。"""
    report = parse_message_updates(
        text, state.get("stat_data"), meta=state.get("meta"),
    )
    state["stat_data"] = report["stat_data"]
    state["display_data"] = report["display_data"]
    state["delta_data"] = report["delta_data"]
    if not isinstance(state.get("initialized_lorebooks"), dict):
        state["initialized_lorebooks"] = {}
    return report


def record_message_update(state: Dict[str, Any], message: Any) -> Dict[str, Any]:
    """把一条消息的更新应用到会话 mvu 状态，并写回消息的 MVU 信封快照。"""
    if not isinstance(state.get("initialized_lorebooks"), dict):
        state["initialized_lorebooks"] = {}
    report = parse_message_updates(
        getattr(message, "content", "") or "", state.get("stat_data"),
        meta=state.get("meta"),
    )
    state["stat_data"] = report["stat_data"]
    try:
        message.stat_data = copy.deepcopy(report["stat_data"])
        message.display_data = copy.deepcopy(report["display_data"])
        message.delta_data = copy.deepcopy(report["delta_data"])
        message.initialized_lorebooks = copy.deepcopy(
            state.get("initialized_lorebooks") or {}
        )
    except AttributeError:
        pass
    return report


def finalize_round_delta(state: Dict[str, Any],
                         reports: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """把同一轮多条消息的 delta 合并到会话状态，并同步 display_data。"""
    delta: Dict[str, Any] = {}
    for report in reports or []:
        report = report or {}
        struct = report.get("delta_struct")
        if isinstance(struct, dict):
            delta = merge_delta_data(delta, struct)
        else:
            # 兼容只带嵌套 delta_data 的旧报告：嵌套树里无法再合并同路径
            # 的 old/new，只保留最后一次展示文本。
            pass
    state["delta_data"] = _delta_tree(delta)
    state["display_data"] = _display_tree(delta, state.get("stat_data"))
    if not isinstance(state.get("initialized_lorebooks"), dict):
        state["initialized_lorebooks"] = {}
    return state["delta_data"]


def strip_update_blocks(text: Optional[str]) -> Optional[str]:
    """从 prompt 副本中剥离更新块与内联初值（存储原文保持不变）。"""
    if not text:
        return text
    return _INLINE_INIT_RE.sub("", _UPDATE_RE.sub("", text))


def _last_state_message(messages: Sequence[Any]) -> Any:
    """最后一条带非空 stat_data 快照的可见 assistant 消息。"""
    for msg in reversed(list(messages or [])):
        if getattr(msg, "role", "") != "assistant":
            continue
        if getattr(msg, "hidden", False):
            continue
        state = getattr(msg, "stat_data", None)
        if isinstance(state, dict) and state:
            return msg
    return None


def last_state(messages: Sequence[Any]) -> Optional[Dict[str, Any]]:
    """从可见消息回溯最后一处非空 stat_data 快照（重新编辑/重生成后重算）。

    空 ``{}`` 快照不算有效状态，避免历史空状态覆盖非空状态。
    """
    msg = _last_state_message(messages)
    if msg is None:
        return None
    return copy.deepcopy(getattr(msg, "stat_data", None))


# ---- 会话级接线 ----


def mvu_active(character: Any, user_settings: Any, cfg: Any) -> bool:
    """该卡在本会话是否启用原生 MVU：卡声明 + 服务端总开关 + 用户开关。"""
    if character is None or not card_uses_mvu(character):
        return False
    if cfg is not None:
        mvu_cfg = getattr(cfg, "mvu", None)
        if mvu_cfg is not None and not bool(getattr(mvu_cfg, "enabled", True)):
            return False
    value = getattr(user_settings, "mvu_enabled", None)
    return True if value is None else bool(value)


def _macro_key_target(key: Any, char_name: str, user_name: str,
                      group_names: Optional[Sequence[str]]) -> Optional[str]:
    """把字面量 ``{{user}}`` 一类的键换成提示词侧同名值；非宏键返回 None。"""
    if not isinstance(key, str):
        return None
    match = _INIT_MACRO_KEY_RE.match(key.strip())
    if match is None:
        return None
    target = _macro_value(match.group(1).lower(), char_name, user_name,
                          group_names)
    return target or None


def _merge_missing(base: Dict[str, Any], extra: Dict[str, Any]) -> None:
    """只补 base 缺失的键，已有值（通常更新过）优先保留。"""
    for key, value in (extra or {}).items():
        if key not in base:
            base[key] = copy.deepcopy(value)
        elif isinstance(base[key], dict) and isinstance(value, dict):
            _merge_missing(base[key], value)


def _rename_macro_keys(value: Any, char_name: str, user_name: str,
                       group_names: Optional[Sequence[str]]) -> bool:
    """递归展开状态里的宏键与宏文本（InitVar 旧数据迁移用）。返回是否改动。"""
    changed = False
    if isinstance(value, dict):
        for key in list(value.keys()):
            target = _macro_key_target(key, char_name, user_name, group_names)
            if target and target != key:
                item = value.pop(key)
                if target in value:
                    if isinstance(value[target], dict) and isinstance(item, dict):
                        _merge_missing(value[target], item)
                else:
                    value[target] = item
                key = target
                changed = True
            child = value.get(key)
            if isinstance(child, str):
                expanded = _expand_init_macros(
                    child, char_name=char_name, user_name=user_name,
                    group_names=group_names,
                )
                if expanded != child:
                    value[key] = expanded
                    changed = True
            elif isinstance(child, (dict, list)):
                if _rename_macro_keys(child, char_name, user_name,
                                      group_names):
                    changed = True
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            if isinstance(item, str):
                expanded = _expand_init_macros(
                    item, char_name=char_name, user_name=user_name,
                    group_names=group_names,
                )
                if expanded != item:
                    value[idx] = expanded
                    changed = True
            elif _rename_macro_keys(item, char_name, user_name, group_names):
                changed = True
    return changed


def _normalize_state_fields(state: Dict[str, Any]) -> bool:
    """补齐 MVU 状态里缺失的新字段（旧数据兼容）。返回是否改动。"""
    changed = False
    for key in ("display_data", "delta_data", "initialized_lorebooks"):
        if not isinstance(state.get(key), dict):
            state[key] = {}
            changed = True
    if not isinstance(state.get("meta"), dict):
        state["meta"] = _new_meta()
        changed = True
    return changed


def _replay_updates_from_initial(session: Any, state: Dict[str, Any],
                                 char_name: str, user_name: str,
                                 group_names: Optional[Sequence[str]]) -> None:
    """从 InitVar 初值顺序重放可见消息的更新块，修复旧版本漏掉的更新。

    只在宏键迁移时调用（一次性）；正常加载仍以消息快照为准。重放比“信任
    最后一个快照”更能恢复此前因路径不匹配被整块丢弃的合法改动。
    """
    base = copy.deepcopy(state.get("initial") or {})
    carrier_id = str(state.get("char_id") or "")
    total_delta: Dict[str, Any] = {}
    meta = state.get("meta")
    for msg in snapshot_messages(session):
        if getattr(msg, "role", "") != "assistant":
            continue
        if getattr(msg, "hidden", False) or getattr(msg, "tombstone", None):
            continue
        content = getattr(msg, "content", "") or ""
        if not content:
            continue
        mid = str(getattr(msg, "character_id", "") or "")
        if mid and carrier_id and mid != carrier_id:
            continue
        report = parse_message_updates(content, base, meta=meta)
        if report["applied"]:
            base = report["stat_data"]
            total_delta = merge_delta_data(
                total_delta, report.get("delta_struct") or {})
            msg.stat_data = copy.deepcopy(base)
            msg.display_data = copy.deepcopy(report["display_data"])
            msg.delta_data = copy.deepcopy(report["delta_data"])
    state["stat_data"] = base
    state["delta_data"] = _delta_tree(total_delta)
    state["display_data"] = _display_tree(total_delta, base)
    if not isinstance(state.get("initialized_lorebooks"), dict):
        state["initialized_lorebooks"] = {}


def migrate_macro_keys(session: Any, char_name: str = "", user_name: str = "",
                       group_names: Optional[Sequence[str]] = None,
                       replay: bool = True) -> bool:
    """迁移旧会话里未展开的 InitVar 宏键，并重放更新块。返回是否改动。

    旧实现直接解析原始 YAML，``{{user}}`` 会作为字面量键留在 ``stat_data``；
    而提示词侧已展开成 ``"用户"``/用户角色名，模型据此生成的 patch 全部
    落空。迁移改名后按消息顺序重放，恢复此前被丢弃的更新。
    """
    state = getattr(session, "mvu", None)
    if not isinstance(state, dict) or not state.get("enabled"):
        return False
    # 只有“状态仍等于初值”时才敢从 messages 重放：若 stat_data 已有
    # 成功更新或用户手工写回，重放会把这些非消息来源的改动覆盖掉。
    pristine = (copy.deepcopy(state.get("stat_data") or {})
                == copy.deepcopy(state.get("initial") or {}))
    changed = False
    for field in ("initial", "stat_data"):
        value = state.get(field)
        if isinstance(value, dict):
            if _rename_macro_keys(value, char_name, user_name, group_names):
                changed = True
    for msg in snapshot_messages(session):
        snapshot = getattr(msg, "stat_data", None)
        if isinstance(snapshot, dict):
            if _rename_macro_keys(snapshot, char_name, user_name, group_names):
                changed = True
    if not changed:
        return False
    if replay and pristine:
        _replay_updates_from_initial(session, state, char_name, user_name,
                                     group_names)
    session.mvu = state
    return True


def ensure_session_state(session: Any, character: Any = None, *,
                         user_name: str = "",
                         group_names: Optional[Sequence[str]] = None,
                         ) -> bool:
    """惰性初始化/换卡重建会话 MVU 状态。返回是否改动（调用方据此落盘）。

    - 载体卡不可解析（被删除或重新导入换了 id）：**保留**已有状态，但会
      迁移未展开的 InitVar 宏键。打开会话时若在这里清空，会把历史
      ``stat_data`` 永久抹掉；
    - 载体卡明确不使用 MVU：清空 ``session.mvu``（非空时才返回 True）；
    - 已初始化且角色一致：只做宏键迁移，通常无操作；
    - 否则按 InitVar 重建，``stat_data`` 回到初值（换卡后旧状态不沿用）。
    """
    state = getattr(session, "mvu", None)
    if not isinstance(state, dict):
        state = {}
    if character is None:
        changed = False
        if state.get("enabled"):
            changed = _normalize_state_fields(state)
            if not state.get("stat_data") and state.get("initial"):
                state["stat_data"] = copy.deepcopy(state.get("initial"))
                state["display_data"] = {}
                state["delta_data"] = {}
                changed = True
            if changed:
                session.mvu = state
        return migrate_macro_keys(session, user_name=user_name,
                                  group_names=group_names) or changed
    if not card_uses_mvu(character):
        if state:
            session.mvu = {}
            return True
        return False
    char_name = str(getattr(character, "name", "") or "")
    char_id = str(getattr(character, "id", "") or "")
    if state.get("initialized") and state.get("char_id") == char_id:
        changed = _normalize_state_fields(state)
        # 旧会话可能因异常停在空状态：initialized 为真但 stat_data 为空时恢复初值
        if not state.get("stat_data") and state.get("initial"):
            state["stat_data"] = copy.deepcopy(state.get("initial"))
            state["display_data"] = {}
            state["delta_data"] = {}
            changed = True
        if changed:
            session.mvu = state
        return migrate_macro_keys(
            session, char_name=char_name, user_name=user_name,
            group_names=group_names,
        ) or changed
    new_state, _warnings = build_initial_state(
        character, user_name=user_name, group_names=group_names,
        first_mes=selected_greeting(
            character, getattr(session, "greeting_index", 0)
        ),
    )
    session.mvu = new_state
    return True


def carrier_character(session: Any, lore: Any) -> Any:
    """会话 MVU 载体卡：首个声明 MVU 的 AI 座位，回退到会话绑定角色。

    与 routes_chat 群聊路径的选取规则一致（会话级状态只跟一张卡走）。
    """
    from ..sessions.resolve import effective_character, member_character

    for m in getattr(session, "members", None) or []:
        if getattr(m, "is_user", False):
            continue
        cand = member_character(m, lore)
        if cand is not None and card_uses_mvu(cand):
            return cand
    return effective_character(session, lore)


def snapshot_messages(session: Any) -> List[Any]:
    """重算用消息序列：优先主私聊窗口，否则合并顶层与全部窗口。"""
    from ..sessions.resolve import primary_thread

    pt = primary_thread(session)
    if pt is not None and pt.messages:
        return list(pt.messages)
    msgs = list(getattr(session, "messages", None) or [])
    for t in getattr(session, "threads", None) or []:
        if t is not pt:
            msgs.extend(getattr(t, "messages", None) or [])
    return msgs


def recover_orphan_state(session: Any) -> bool:
    """载体卡已不可解析时，从消息快照恢复被旧版本清空的会话状态。

    旧实现会在打开「引用了已删除角色卡」的会话时把 ``session.mvu`` 清成
    ``{}``；消息快照仍在，可据此重建最小状态，让面板重新显示最新数值。
    仅在状态未启用且确有快照时生效，避免误复活普通会话。
    """
    state = getattr(session, "mvu", None)
    if isinstance(state, dict) and state.get("enabled"):
        return False
    messages = snapshot_messages(session)
    msg = _last_state_message(messages)
    if msg is None:
        return False
    latest = copy.deepcopy(msg.stat_data)
    session.mvu = {
        "enabled": True,
        "initialized": True,
        "char_id": str(getattr(session, "character_id", "") or ""),
        "initial": {},
        "stat_data": latest,
        "meta": _new_meta(),
        "display_data": (
            copy.deepcopy(msg.display_data)
            if isinstance(getattr(msg, "display_data", None), dict) else {}
        ),
        "delta_data": (
            copy.deepcopy(msg.delta_data)
            if isinstance(getattr(msg, "delta_data", None), dict) else {}
        ),
        "initialized_lorebooks": (
            copy.deepcopy(msg.initialized_lorebooks)
            if isinstance(getattr(msg, "initialized_lorebooks", None), dict)
            else {}
        ),
    }
    return True


def session_user_name(session: Any, lore: Any) -> str:
    """用户角色名；与提示词侧一致（无用户卡时返回空串，宏回退成 "用户"）。"""
    try:
        from ..sessions.resolve import member_character, user_seat

        user_char = member_character(user_seat(session), lore)
        return str(getattr(user_char, "name", "") or "")
    except Exception:
        return ""


def sync_session_state(session: Any, lore: Any) -> bool:
    """会话加载时的惰性初始化 + 快照重算。返回是否改动（调用方据此落盘）。"""
    character = carrier_character(session, lore)
    user_name = session_user_name(session, lore)
    changed = ensure_session_state(session, character, user_name=user_name)
    if character is None and recover_orphan_state(session):
        # 孤儿状态来自消息快照，initial 为空：只改名、不从空初值重放
        migrate_macro_keys(session, user_name=user_name, replay=False)
        changed = True
    if recompute_state(session, snapshot_messages(session)):
        changed = True
    return changed


def recompute_state(session: Any, messages: Sequence[Any]) -> bool:
    """按可见消息的最后非空快照重算当前状态（编辑/重生成/删除/切换变体后）。

    无有效快照（或最新快照是空 ``{}``）时回到 InitVar 初值。返回是否改动。
    """
    state = getattr(session, "mvu", None)
    if not isinstance(state, dict) or not state.get("enabled"):
        return False
    changed = _normalize_state_fields(state)
    msg = _last_state_message(messages)
    if msg is not None:
        latest = copy.deepcopy(msg.stat_data)
        display = (
            copy.deepcopy(msg.display_data)
            if isinstance(getattr(msg, "display_data", None), dict) else {}
        )
        delta = (
            copy.deepcopy(msg.delta_data)
            if isinstance(getattr(msg, "delta_data", None), dict) else {}
        )
        lorebooks = getattr(msg, "initialized_lorebooks", None)
        if isinstance(lorebooks, dict):
            state["initialized_lorebooks"] = copy.deepcopy(lorebooks)
    else:
        latest = copy.deepcopy(state.get("initial") or {})
        display = {}
        delta = {}
    if state.get("stat_data") != latest:
        state["stat_data"] = latest
        changed = True
    if state.get("display_data") != display:
        state["display_data"] = display
        changed = True
    if state.get("delta_data") != delta:
        state["delta_data"] = delta
        changed = True
    session.mvu = state
    return changed
